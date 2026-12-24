//! The request to the computer-use model through the gateway stand-in, and the live context of a voice. Ported from
//! desktop/test/computer-inference.test.mjs, computer-providers.test.mjs (selection and refusals) and live-context.test.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, json};
use bk_computer::{
    Abort, Neighbours, Signal,
    inference::{InlineImage, ModelRequest, check_computer_model, stream_computer_model},
    live_context::{live_context_for, name_from_user},
    neighbours::{Gateway, Profiles, Providers, Streamed, Target},
};
use bk_core::{BoxFuture, Headless, Opening, Workspace};
use bk_state::{Bot, Chat};
use parking_lot::Mutex;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

fn selection() -> Value {
    json!({"provider": "openrouter", "model": "openai/gpt-4o", "reasoningEffort": "low"})
}

fn entry(vision: bool) -> Value {
    json!({"id": "openai/gpt-4o", "provider": "openrouter", "available": true, "efforts": ["low"], "vision": vision})
}

fn event(value: Value) -> String {
    format!("data: {value}\r\n\r\n")
}

fn text(content: &str) -> String {
    event(json!({"choices": [{"index": 0, "delta": {"content": content}}]}))
}

/// The provider and the gateway in one: a catalog, and a body the test writes by hand.
struct Fakes {
    catalog: Mutex<Vec<Value>>,
    sent: Mutex<Vec<Value>>,
    body: Mutex<Option<mpsc::Receiver<Result<Vec<u8>>>>>,
    cut: Mutex<Option<Signal>>,
    held: bool,
}

impl Providers for Fakes {
    fn is_enabled(&self, id: &str) -> bool {
        id == "openrouter"
    }
    fn held(&self, _choice: &Value) -> bool {
        self.held
    }
    fn status(&self, _id: &str) -> BoxFuture<Option<Value>> {
        Box::pin(async { Some(json!({"connected": true})) })
    }
    fn catalog(&self) -> BoxFuture<Result<Vec<Value>>> {
        let rows = self.catalog.lock().clone();
        Box::pin(async move { Ok(rows) })
    }
}

impl Gateway for Fakes {
    fn api(&self, _: &Value, _: &Value, _: &Value) -> BoxFuture<Result<String>> {
        Box::pin(async { Ok("completions".to_owned()) })
    }
    fn send(&self, _target: &Target, body: Value, signal: Signal) -> BoxFuture<Result<Streamed>> {
        self.sent.lock().push(body);
        *self.cut.lock() = Some(signal);
        let body = self.body.lock().take();
        Box::pin(async move {
            let body = body.ok_or_else(|| Error::new("no body"))?;
            Ok(Streamed { status: 200, content_type: Some("text/event-stream".into()), body })
        })
    }
}

struct Rig {
    ws: Arc<Workspace>,
    neighbours: Neighbours,
    fakes: Arc<Fakes>,
    write: mpsc::Sender<Result<Vec<u8>>>,
    _dir: tempfile::TempDir,
}

fn rig(vision: bool, held: bool) -> Rig {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let (write, body) = mpsc::channel(16);
    let fakes = Arc::new(Fakes { catalog: Mutex::new(vec![entry(vision)]), sent: Mutex::default(), body: Mutex::new(Some(body)), cut: Mutex::default(), held });
    let neighbours = Neighbours { providers: fakes.clone(), gateway: fakes.clone(), ..Neighbours::default() };
    Rig { ws, neighbours, fakes, write, _dir: dir }
}

fn request(images: Vec<InlineImage>) -> ModelRequest {
    ModelRequest { system: Some("System".into()), prompt: "Question".into(), images, bot_id: "bot".into(), chat_id: "chat".into() }
}

fn image() -> InlineImage {
    InlineImage { data: "/9j/2Q==".into(), mime_type: "image/jpeg".into() }
}

#[tokio::test]
async fn the_gateway_streams_jpeg_input_and_yields_text_before_the_provider_can_finish() {
    let r = rig(true, false);
    assert_eq!(check_computer_model(&r.neighbours, &selection(), true, None).await.expect("checked"), selection());
    let mut reply = stream_computer_model(&r.ws, &r.neighbours, selection(), request(vec![image()]), None);
    // A ping, hidden reasoning, and a character cut across two reads.
    r.write
        .send(Ok((": ping\r\n\r\n".to_owned() + &event(json!({"choices": [{"delta": {"reasoning_content": "hidden"}}]}))).into_bytes()))
        .await
        .expect("sent");
    let first = text("caf\u{e9}").into_bytes();
    let cut = first.iter().position(|byte| *byte == 0xc3).expect("a two-byte character") + 1;
    r.write.send(Ok(first[..cut].to_vec())).await.expect("sent");
    r.write.send(Ok(first[cut..].to_vec())).await.expect("sent");
    assert_eq!(reply.next().await.expect("a piece").as_deref(), Some("caf\u{e9}"));
    let body = r.fakes.sent.lock()[0].clone();
    assert_eq!(body.text("model"), Some("openai/gpt-4o"));
    assert_eq!(body.at("stream"), &Value::Bool(true));
    assert_eq!(body.at("reasoning"), &json!({"effort": "low"}));
    assert_eq!(
        body.at("messages"),
        &json!([
            {"role": "system", "content": "System"},
            {"role": "user", "content": [{"type": "text", "text": "Question"}, {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,/9j/2Q=="}}]}
        ])
    );
    assert!(body.at("tools").is_null());
    r.write.send(Ok((text("!") + &event(json!({"choices": [{"delta": {}, "finish_reason": "stop"}]}))).into_bytes())).await.expect("sent");
    r.write
        .send(Ok((event(json!({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 3}})) + "data: [DONE]\n\n").into_bytes()))
        .await
        .expect("sent");
    drop(r.write);
    assert_eq!(reply.next().await.expect("a piece").as_deref(), Some("!"));
    assert_eq!(reply.next().await.expect("the end"), None);
    assert_eq!(reply.next().await.expect("still the end"), None);
}

#[tokio::test]
async fn a_missing_disabled_held_or_incompatible_choice_never_reaches_a_substitute() {
    let r = rig(false, false);
    assert_eq!(check_computer_model(&r.neighbours, &selection(), false, None).await.expect("checked"), selection());
    let refusal = |result: Result<Value>| result.err().map(|error| error.message().to_owned()).unwrap_or_default();
    assert!(refusal(check_computer_model(&r.neighbours, &selection(), true, None).await).contains("images"));
    assert!(
        refusal(stream_computer_model(&r.ws, &r.neighbours, selection(), request(vec![image()]), None).next().await.map(|_| Value::Null)).contains("images")
    );
    for other in [
        json!({"provider": "removed", "model": "openai/gpt-4o"}),
        json!({"provider": "openrouter", "model": "openai/gpt-4o", "reasoningEffort": "high"}),
        json!({"provider": "openrouter", "model": "not-listed"}),
        json!({}),
    ] {
        assert!(refusal(check_computer_model(&r.neighbours, &other, false, None).await).contains("unavailable"), "{other}");
    }
    r.fakes.catalog.lock()[0]["available"] = Value::Bool(false);
    assert!(refusal(check_computer_model(&r.neighbours, &selection(), false, None).await).contains("unavailable"));
    r.fakes.catalog.lock()[0] = json!({"id": "alias", "provider": "openrouter", "available": true, "resolvedModel": "openai/gpt-4o", "efforts": ["low"]});
    assert!(refusal(check_computer_model(&r.neighbours, &selection(), false, None).await).contains("unavailable"));
    let held = rig(true, true);
    assert!(refusal(check_computer_model(&held.neighbours, &selection(), false, None).await).contains("hold"));
    assert!(r.fakes.sent.lock().is_empty() && held.fakes.sent.lock().is_empty(), "nothing was sent");
}

#[tokio::test]
async fn stopping_interrupts_a_pending_read_and_cancels_the_upstream_request() {
    let r = rig(true, false);
    let stop = Abort::new();
    let mut reply = stream_computer_model(&r.ws, &r.neighbours, selection(), request(vec![]), Some(stop.signal()));
    r.write.send(Ok(text("start").into_bytes())).await.expect("sent");
    assert_eq!(reply.next().await.expect("a piece").as_deref(), Some("start"));
    let pending = tokio::spawn(async move { reply.next().await });
    tokio::task::yield_now().await;
    stop.stop();
    let error = pending.await.expect("joined").expect_err("an error");
    assert_eq!(error.code(), Some("AbortError"));
    assert!(r.fakes.cut.lock().as_ref().is_some_and(Signal::is_aborted), "the upstream request was cancelled");
    let again = stream_computer_model(&r.ws, &r.neighbours, selection(), request(vec![]), Some(stop.signal())).next().await.expect_err("an error");
    assert_eq!(again.code(), Some("AbortError"));
    assert_eq!(r.fakes.sent.lock().len(), 1);
}

#[tokio::test]
async fn a_reply_that_stopped_short_or_never_wrote_is_an_error() {
    let r = rig(true, false);
    let mut reply = stream_computer_model(&r.ws, &r.neighbours, selection(), request(vec![]), None);
    r.write.send(Ok(text("half").into_bytes())).await.expect("sent");
    drop(r.write);
    assert_eq!(reply.next().await.expect("a piece").as_deref(), Some("half"));
    let error = reply.next().await.expect_err("an error");
    assert!(error.message().contains("did not finish"), "{}", error.message());
    let r = rig(true, false);
    let mut empty = stream_computer_model(&r.ws, &r.neighbours, selection(), request(vec![]), None);
    r.write.send(Ok(b"data: [DONE]\n\n".to_vec())).await.expect("sent");
    drop(r.write);
    assert!(empty.next().await.is_err());
}

struct Files(Vec<(&'static str, &'static str)>, Mutex<usize>, Option<&'static str>);

impl Profiles for Files {
    fn profile(&self, _ws: &Arc<Workspace>, _bot: &str, file: &str) -> String {
        self.0.iter().find(|(name, _)| *name == file).map(|(_, body)| (*body).to_owned()).unwrap_or_default()
    }
    fn voice_digest(&self, _ws: &Arc<Workspace>, _bot: &str) -> Option<String> {
        *self.1.lock() += 1;
        self.2.map(str::to_owned)
    }
}

fn chat_world() -> (Arc<Workspace>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "bot-1".into(), name: "Pip".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat-1".into(), bot_id: "bot-1".into(), ..Chat::default() });
    }
    (ws, dir)
}

#[test]
fn the_context_gives_the_name_and_whole_profiles_when_no_digest_exists() {
    let (ws, _dir) = chat_world();
    let user = "Name: Alex Example\n\nPrefers short answers.";
    let files = Arc::new(Files(vec![("IDENTITY.md", "# Pip\n\nidentity"), ("PERSONALITY.md", "Use dry humor."), ("USER.md", user)], Mutex::new(0), None));
    let neighbours = Neighbours { profiles: files.clone(), ..Neighbours::default() };
    let context = live_context_for(&ws, &neighbours, "chat-1", "bot-1", None);
    assert_eq!(context.text("userName"), Some("Alex Example"));
    assert_eq!(context.text("user"), Some(user));
    assert_eq!(context.text("identity"), Some("# Pip\n\nidentity"));
    assert_eq!(context.text("personality"), Some("Use dry humor."));
    assert!(context.at("digest").is_null());
    assert_eq!(*files.1.lock(), 1, "the digest is asked for, so a missing one gets scheduled");
    assert_eq!(live_context_for(&ws, &neighbours, "missing", "bot-1", None), json!({}));
    assert_eq!(live_context_for(&ws, &neighbours, "chat-1", "other", None), json!({}));
}

#[test]
fn the_owner_gets_the_digest_and_a_member_only_the_bots_identity() {
    let (ws, _dir) = chat_world();
    let body = "## Bot\nPip is a concise garden assistant.\n\n## Standing Rules\n- Quiet after 10pm.";
    let files = Arc::new(Files(
        vec![("IDENTITY.md", "# Pip\nGarden assistant."), ("USER.md", "Name: Alex Example\nOwner private preferences.")],
        Mutex::new(0),
        Some(body),
    ));
    let neighbours = Neighbours { profiles: files.clone(), ..Neighbours::default() };
    let owner = live_context_for(&ws, &neighbours, "chat-1", "bot-1", None);
    assert_eq!(owner.text("userName"), Some("Alex Example"));
    assert_eq!(owner.text("digest"), Some(body));
    assert!(owner.at("identity").is_null() && owner.at("user").is_null());
    let member = live_context_for(&ws, &neighbours, "chat-1", "bot-1", Some("member-1"));
    assert!(member.at("digest").is_null() && member.at("userName").is_null() && member.at("user").is_null());
    assert!(member.text("identity").is_some_and(|identity| identity.contains("Garden assistant")));
    assert_eq!(*files.1.lock(), 1, "a member never asks for the owner's digest");
}

#[test]
fn only_an_explicit_name_line_gives_a_name() {
    assert_eq!(name_from_user("Name: Alex Example\nlikes tea").as_deref(), Some("Alex Example"));
    assert_eq!(name_from_user("intro\r\n  name :  Sam  \r\n").as_deref(), Some("Sam"));
    assert_eq!(name_from_user("My name is Alex"), None);
}

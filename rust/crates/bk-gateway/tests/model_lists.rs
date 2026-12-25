//! A chat opens on what a connection last listed and has it read again behind it, as the JavaScript
//! provider registry does (desktop/test/session-catalog.test.mjs). The model lists are the ChatGPT
//! plan's, from a Codex that holds its answer when told to; nothing leaves the computer.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_gateway::{CodexCli, CodexFuture, Gateway, GatewayError, GatewayOptions, HttpClient, HttpFuture, HttpRequest, ModelEntry};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

/// No service is reachable: only the plan's list is read here.
struct Offline;

impl HttpClient for Offline {
    fn send(&self, _request: HttpRequest, _cancel: CancellationToken) -> HttpFuture {
        Box::pin(async { Err(GatewayError::Message("offline".into())) })
    }
}

#[derive(Default)]
struct Held {
    /// The ids it lists; none when it fails.
    lists: Mutex<Option<Vec<&'static str>>>,
    gate: Mutex<Option<Arc<Semaphore>>>,
    asked: AtomicUsize,
}

impl Held {
    fn says(&self, ids: &[&'static str]) {
        *self.lists.lock().expect("lists") = Some(ids.to_vec());
    }

    fn fails(&self) {
        *self.lists.lock().expect("lists") = None;
    }

    fn hold(&self) {
        *self.gate.lock().expect("gate") = Some(Arc::new(Semaphore::new(0)));
    }

    fn release(&self) {
        if let Some(gate) = self.gate.lock().expect("gate").take() {
            gate.close();
        }
    }

    fn asked(&self) -> usize {
        self.asked.load(Ordering::SeqCst)
    }
}

struct Codex(Arc<Held>);

impl CodexCli for Codex {
    fn renew(&self) -> CodexFuture<()> {
        Box::pin(async { Ok(()) })
    }

    fn models(&self) -> CodexFuture<Vec<ModelEntry>> {
        let held = self.0.clone();
        Box::pin(async move {
            held.asked.fetch_add(1, Ordering::SeqCst);
            let gate = held.gate.lock().expect("gate").clone();
            if let Some(gate) = gate {
                let _ = gate.acquire().await;
            }
            let ids = held.lists.lock().expect("lists").clone().ok_or_else(|| GatewayError::Message("down".into()))?;
            let entry = |id: &str| ModelEntry {
                id: id.to_owned(),
                name: id.to_owned(),
                context_window: None,
                max_prompt: None,
                max_output: None,
                efforts: Vec::new(),
                default_effort: None,
                vision: false,
                tools: true,
                recommended: false,
            };
            Ok(ids.into_iter().map(entry).collect())
        })
    }
}

/// The plan's list as a chat opening on `model` of `own` reads it, or with `None` as a picker does.
async fn listed(gateway: &Gateway, opening: Option<(&str, &str)>) -> Vec<String> {
    let connections = match opening {
        Some((own, model)) => gateway.connections_opening(own, model).await,
        None => gateway.connections().await,
    };
    connections.iter().filter(|connection| connection.id == "chatgpt").flat_map(|connection| connection.models.iter().map(|model| model.id.clone())).collect()
}

/// Whether the read is still waiting after a moment.
async fn waits(read: &mut (impl Future<Output = Vec<String>> + Unpin)) -> bool {
    tokio::time::timeout(Duration::from_millis(100), read).await.is_err()
}

/// Makes what was read before old.
async fn age() {
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(11 * 60)).await;
    tokio::time::resume();
}

async fn started() -> (Gateway, Arc<Held>, tempfile::TempDir) {
    let home = tempfile::tempdir().expect("a codex folder");
    std::fs::write(home.path().join("auth.json"), r#"{"tokens":{"access_token":"made-up","account_id":"a1"}}"#).expect("a sign-in");
    let held = Arc::new(Held::default());
    held.says(&["one"]);
    let options = GatewayOptions { codex_home: Some(home.path().to_owned()), keyed_dir: Some(home.path().join("keyed")), ..GatewayOptions::default() };
    let gateway = Gateway::start_with(options, Arc::new(Offline), Some(Arc::new(Codex(held.clone())))).await.expect("the gateway starts");
    (gateway, held, home)
}

#[tokio::test]
async fn an_aged_list_is_given_at_once_and_one_read_behind_it_serves_the_next() {
    let (gateway, held, _home) = started().await;
    let mine = Some(("chatgpt", "one"));
    held.hold();
    {
        let mut first = Box::pin(listed(&gateway, mine));
        assert!(waits(&mut first).await, "a first answer is waited for");
        held.release();
        assert_eq!(first.await, ["one"]);
    }
    age().await;
    held.says(&["one", "two"]);
    held.hold();
    assert_eq!(listed(&gateway, mine).await, ["one"]);
    assert_eq!(listed(&gateway, mine).await, ["one"], "still being read: still the last answer");
    let mut picker = Box::pin(listed(&gateway, None));
    assert!(waits(&mut picker).await, "a picker waits for the current list");
    assert_eq!(held.asked(), 2, "both chats and the picker share one read");
    held.release();
    assert_eq!(picker.await, ["one", "two"]);
    assert_eq!(listed(&gateway, mine).await, ["one", "two"]);
    assert_eq!(held.asked(), 2);
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_chat_waits_for_its_own_list_that_lacks_its_model_or_failed_and_no_other() {
    let (gateway, held, _home) = started().await;
    assert_eq!(listed(&gateway, None).await, ["one"]);

    age().await;
    held.says(&["one", "new"]);
    held.hold();
    assert_eq!(listed(&gateway, Some(("openrouter", "new"))).await, ["one"], "another connection's chat doesn't wait");
    {
        let mut own = Box::pin(listed(&gateway, Some(("chatgpt", "new"))));
        assert!(waits(&mut own).await, "its own list doesn't have the model yet");
        held.release();
        assert_eq!(own.await, ["one", "new"]);
    }

    // A read that fails keeps the last list; the next chat of this connection waits for a good one.
    age().await;
    held.fails();
    assert_eq!(listed(&gateway, Some(("chatgpt", "one"))).await, ["one", "new"]);
    assert_eq!(listed(&gateway, None).await, ["one", "new"]);
    held.says(&["three"]);
    held.hold();
    assert_eq!(listed(&gateway, Some(("openrouter", "x"))).await, ["one", "new"]);
    let mut own = Box::pin(listed(&gateway, Some(("chatgpt", "one"))));
    assert!(waits(&mut own).await, "the last read failed");
    held.release();
    assert_eq!(own.await, ["three"]);
    gateway.shutdown().await;
}

#[tokio::test]
async fn a_list_from_before_another_sign_in_is_given_to_nobody() {
    let (gateway, held, _home) = started().await;
    let mine = Some(("chatgpt", "one"));
    assert_eq!(listed(&gateway, mine).await, ["one"]);
    held.says(&["one", "theirs"]);
    gateway.forget_models("chatgpt");
    held.hold();
    let mut chat = Box::pin(listed(&gateway, mine));
    assert!(waits(&mut chat).await, "a fresh list is waited for, however young the last one is");
    // The account changes once more while that is read: the answer to it is the old account's.
    gateway.forget_models("chatgpt");
    let before = held.gate.lock().expect("gate").replace(Arc::new(Semaphore::new(0)));
    before.expect("the first read is held").close();
    assert!(waits(&mut chat).await, "the late answer isn't taken, and the list is read again");
    held.says(&["one", "yours"]);
    held.release();
    assert_eq!(chat.await, ["one", "yours"]);
    assert_eq!(listed(&gateway, mine).await, ["one", "yours"]);
    gateway.shutdown().await;
}

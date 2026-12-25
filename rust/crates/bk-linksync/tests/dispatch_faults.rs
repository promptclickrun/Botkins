//! A feature that breaks while it answers a phone's call: the phone is told in a plain sentence, and
//! the calls that go on beside it are answered as if nothing happened. And a call that has to read a lot holds up nobody else.

mod common;

use std::sync::Arc;

use bk_base::{Error, Value, json};
use bk_core::{BoxFuture, Headless, Opening, Registry, Workspace};
use bk_engine::install;
use bk_linksync::{
    dispatch::{Came, Desk as LinkDesk, Dispatch, Filled, Folders},
    side::{Principal, Side},
    sync::{LinkSync, Via},
};
use common::Desk;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// What the Link keeps of its own, as far as a call needs it.
struct Table(Desk);

impl Side for Table {
    fn spaces_seen(&self, _records: &[Value]) {}

    fn principal(&self, device: &str) -> Option<Principal> {
        self.0.principal(device)
    }

    fn device_kind(&self, device: &str) -> Option<String> {
        self.0.device_kind(device)
    }

    fn team(&self) -> Arc<Value> {
        self.0.team()
    }

    fn revision(&self) -> u64 {
        self.0.revision()
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.0.changes()
    }

    fn part(&self, name: &str) -> Value {
        self.0.part(name)
    }
}

impl LinkDesk for Table {
    fn audit(&self, _person: &str, _what: &str, _about: Option<&str>) {}

    fn keep_view(&self, _member: &str, _view: Value) -> bk_base::Result<()> {
        Ok(())
    }

    fn fill_in(&self, _method: &str, args: Vec<Value>) -> BoxFuture<bk_base::Result<Filled>> {
        Box::pin(async move { Ok(Filled { args, secrets: Vec::new() }) })
    }

    fn folders(&self) -> Arc<Folders> {
        Arc::new(Folders { home: "/home".into(), allowed: Box::new(|_| Box::pin(async { Err(Error::new("No folders here.")) })) })
    }
}

/// A harness that is never asked anything: no turn is made here.
struct Idle;

impl bk_engine::Harness for Idle {
    fn call(&self, _method: &'static str, _params: Value, _cancel: CancellationToken) -> BoxFuture<Result<Value, bk_proto::RpcError>> {
        Box::pin(async { Ok(Value::Null) })
    }
}

struct Phone {
    _folder: tempfile::TempDir,
    ws: Arc<Workspace>,
    sync: Arc<LinkSync>,
    dispatch: Arc<Dispatch>,
}

fn phone() -> Phone {
    let folder = tempfile::tempdir().unwrap();
    let opening =
        Opening { dir: folder.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).unwrap();
    let mut registry = Registry::default();
    let engine = install(&ws, &mut registry, Arc::new(Idle));
    registry.answer("link.fine", |_| Ok(json!("fine")));
    registry.answer("link.boom", |_| panic!("a feature broke: /Users/somebody/secret"));
    registry.call("link.boom.later", |_| async {
        tokio::task::yield_now().await;
        panic!("a feature broke after it waited: token-1234");
    });
    registry.work("link.boom.work", |_| panic!("a feature broke on a thread of its own: token-1234"));
    // A large transfer that breaks must not leave the way marked as busy.
    registry.answer("link.upload", |_| panic!("a transfer broke"));
    ws.set_registry(registry);
    let desk = Arc::new(Table(Desk::default()));
    let inbox = common::inbox(&ws);
    let sync = LinkSync::new(ws.clone(), engine.clone(), desk.clone(), "e".into(), inbox);
    tokio::spawn(sync.clone().run());
    let dispatch = Dispatch::new(ws.clone(), engine, sync.clone(), desk);
    Phone { _folder: folder, ws, sync, dispatch }
}

impl Phone {
    async fn call(&self, method: &str, args: Vec<Value>) -> Value {
        let session = self.sync.session("session-phone", "phone");
        let came = Came { session, seq: None, via: Via::Direct, gone: CancellationToken::new(), push: None };
        serde_json::from_str(&self.dispatch.answer(came, method, args).await).unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_of_a_feature_that_panics_is_answered_with_a_plain_sentence_and_the_next_call_goes_on() {
    let phone = phone();
    for method in ["link.boom", "link.boom.later", "link.boom.work"] {
        let answer = phone.call(method, vec![]).await;
        assert_eq!(answer, json!({"e": {"message": bk_base::error::SYSTEM_ERROR}}), "{method}");
        // Nothing of the panic, which may name a path or a secret, reaches a phone.
        assert!(!answer.to_string().contains("secret") && !answer.to_string().contains("token-1234"), "{answer}");
        assert_eq!(phone.call("link.fine", vec![]).await, json!({"r": "fine"}), "after {method}");
    }
    // The news is answered too: the session is the same, and nothing of it was lost.
    let news = phone.call("link.sync", vec![json!({"epoch": "e", "have": {}, "watch": []})]).await;
    assert!(news["r"]["parts"].is_object(), "{news}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn calls_that_panic_beside_calls_that_do_not_each_get_their_own_answer() {
    let phone = Arc::new(phone());
    let calls: Vec<_> = (0..40)
        .map(|at| {
            let phone = phone.clone();
            tokio::spawn(async move {
                let method = ["link.boom", "link.fine", "link.boom.later", "link.fine"][at % 4];
                (method, phone.call(method, vec![]).await)
            })
        })
        .collect();
    for call in calls {
        let (method, answer) = call.await.unwrap();
        let expected = if method.contains("boom") { json!({"e": {"message": bk_base::error::SYSTEM_ERROR}}) } else { json!({"r": "fine"}) };
        assert_eq!(answer, expected, "{method}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_transfer_that_panics_leaves_the_way_as_free_as_it_was() {
    let phone = phone();
    assert_eq!(phone.sync.load(Via::Direct).to_bits(), 0.0f64.to_bits());
    assert_eq!(phone.call("link.upload", vec![]).await["e"]["message"], bk_base::error::SYSTEM_ERROR);
    assert_eq!(phone.sync.load(Via::Direct).to_bits(), 0.0f64.to_bits(), "no transfer is counted as on its way any more");
    assert_eq!(phone.sync.load(Via::Relay).to_bits(), 0.0f64.to_bits());
}

/// Who goes back through a long chat asks for one page after another. The messages, the steps of their turns and whether a
/// quiet turn is shown at all are on disk.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nobody_waits_while_an_older_page_is_read() {
    let phone = phone();
    let store = phone.ws.store();
    {
        let mut state = phone.ws.write();
        let mut chat: bk_state::Chat = serde_json::from_value(json!({"id": "long", "botId": "ada", "time": 1})).unwrap();
        for at in 0..900 {
            let turn = at / 2;
            let line = json!({"role": if at % 2 == 0 { "user" } else { "assistant" }, "text": format!("Line {at}"), "time": at, "runId": format!("r{turn}")});
            chat.messages.push(serde_json::from_value(line).unwrap());
        }
        state.add_chat(chat);
        for turn in 0..450 {
            // Every third did nothing but react to a message: no app is told of it.
            let step = if turn % 3 == 0 {
                json!({"id": "s", "name": "react", "status": "Done"})
            } else {
                json!({"id": "s", "name": "shell", "status": "Done", "output": "x"})
            };
            let run = json!({"id": format!("r{turn}"), "chatId": "long", "time": turn, "finished": turn, "status": "Completed", "silent": true});
            let mut run: bk_state::Run = serde_json::from_value(run).unwrap();
            run.steps = vec![serde_json::from_value(step).unwrap()].into();
            state.add_run(run);
        }
    }
    store.flush().await.unwrap();
    assert!(!store.rest(&std::collections::HashSet::new()), "the chat is on disk");

    let reads = || (store.message_page_reads(), store.step_page_reads());
    let held = || (store.message_page_reads_held(), store.step_page_reads_held());
    let (before, held_before) = (reads(), held());
    let answer = phone.call("link.messages", vec![json!("long"), json!(300), json!(60)]).await;
    let page = &answer["r"];
    assert_eq!((page["from"].as_u64(), page["total"].as_u64(), page["messages"].as_array().map(Vec::len)), (Some(240), Some(900), Some(60)), "{answer}");
    let texts = (page["messages"][0]["text"].as_str(), page["messages"][59]["text"].as_str());
    assert_eq!(texts, (Some("Line 240"), Some("Line 299")));
    // Turns 120 to 149, newest first, without every third.
    let runs: Vec<&str> = page["runs"].as_array().unwrap().iter().filter_map(|run| run["id"].as_str()).collect();
    assert_eq!((runs.len(), runs.first(), runs.last()), (20, Some(&"r149"), Some(&"r121")));
    let after = reads();
    assert!(after.0 > before.0 && after.1 > before.1, "the page came from disk: {before:?} {after:?}");
    assert_eq!(held(), held_before, "everyone waited while the page was read");
}

//! What the Inbox takes from this host (desktop/external-inbox): its turns go through the engine's
//! admission, and a to-do given to a bot becomes a task of the Task Board.
//!
//! Neither port owns what it calls: the Inbox is a feature of the workspace that holds the engine and the
//! board, so each keeps a weak reference and refuses once the other is gone.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Map, Result, Value, json};
use bk_core::{Sent, Workspace};
use bk_engine::TurnEngine;
use bk_inbox::{delivery::Admission, install::Options, todos::TaskMaker};
use bk_state::State;
use bk_tasks::Tasks;
use tokio::runtime::Handle;

/// The options for [`bk_inbox::install::Hub::install`], with the cell the Task Board is put in once it is installed (the
/// Inbox goes in first, so the board can be given its ports). Call it inside the host's runtime, which the Inbox's
/// timers and pumps then run on. Order plans are not offered until the peers can be paid.
pub fn options(engine: &Arc<TurnEngine>) -> (Options, Arc<OnceLock<Weak<Tasks>>>) {
    let board = Arc::new(OnceLock::new());
    let options =
        Options { admission: Arc::new(Admitting(Arc::downgrade(engine))), tasks: Arc::new(Making(board.clone())), purchases: None, runtime: Handle::current() };
    (options, board)
}

fn closing() -> Error {
    Error::new("Botkins is closing")
}

/// Starts the turn of a request the Inbox let in. The engine takes the reference apart from the options, so only
/// this host can admit a turn.
struct Admitting(Weak<TurnEngine>);

impl Admission for Admitting {
    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map, inbox: Value) -> Result<Sent> {
        self.0.upgrade().ok_or_else(closing)?.send_admitted(ws, chat, text, options, inbox)
    }
}

/// Makes the task of a to-do that is given to a bot, in the state the to-do's call already holds.
struct Making(Arc<OnceLock<Weak<Tasks>>>);

impl TaskMaker for Making {
    fn make(&self, state: &mut State, title: &str, bot: &str) -> Result<String> {
        let tasks = self.0.get().and_then(Weak::upgrade).filter(|tasks| !tasks.is_closed()).ok_or_else(closing)?;
        let id = tasks.save_in(state, &json!({"title": title, "botId": bot, "status": "ready", "review": "person", "pipelineId": null}), "person")?;
        tasks.wake();
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use bk_base::Json;
    use bk_core::{Args, BoxFuture, Call, Caller, Engine, Headless, Opening, Registry};
    use bk_engine::Harness;
    use bk_inbox::install::Hub;
    use bk_proto::{RpcError, session::call};
    use bk_state::{Bot, Chat, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    /// A model that answers every message at once.
    struct Quick;

    impl Harness for Quick {
        fn call(&self, method: &'static str, params: Value, _: CancellationToken) -> BoxFuture<std::result::Result<Value, RpcError>> {
            Box::pin(async move {
                match method {
                    call::OPEN => Ok(json!({"resumed": false, "harness": "botkins", "model": params.at("spec").at("model")})),
                    call::SEND => Ok(json!({"text": "Totals checked"})),
                    _ => Ok(Value::Null),
                }
            })
        }
    }

    struct World {
        ws: Arc<Workspace>,
        engine: Arc<TurnEngine>,
        tasks: Arc<Tasks>,
        admission: Arc<dyn Admission>,
        _dir: tempfile::TempDir,
    }

    fn world() -> World {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let mut registry = Registry::default();
        let engine = bk_engine::install(&ws, &mut registry, Arc::new(Quick));
        let (options, board) = options(&engine);
        let admission = options.admission.clone();
        Hub::install(&ws, &mut registry, options);
        let tasks = bk_tasks::install(&ws, &mut registry);
        board.set(Arc::downgrade(&tasks)).expect("a fresh cell");
        ws.set_registry(registry);
        {
            let mut state = ws.write();
            *state.settings_mut() = json!({"model": {"provider": "codex", "model": "m"}, "approval": "ask", "chatDisplay": {}});
            state.bots_mut().push(Bot { id: "ada".into(), name: "Ada".into(), ..Bot::default() });
            state.add_chat(Chat {
                id: "chat".into(),
                bot_id: "ada".into(),
                title: Some("Inbox: Agent A".into()),
                time: 1,
                created_at: Some(1),
                ..Chat::default()
            });
        }
        World { ws, engine, tasks, admission, _dir: dir }
    }

    impl World {
        async fn todo(&self, input: Value) -> Result<Value> {
            let caller = Caller::local();
            self.ws.call(Call { ws: self.ws.clone(), method: "inboxTodos".into(), args: Args(vec![input]), caller, cancel: CancellationToken::new() }).await
        }

        fn board(&self) -> Vec<Value> {
            bk_tasks::util::tasks(&self.ws.read()).to_vec()
        }

        fn rows(&self) -> Value {
            self.ws.read().key("inboxTodos").clone()
        }

        async fn quiet(&self) {
            let begun = Instant::now();
            while self.ws.active.has("chat") || self.ws.read().runs().iter().any(Run::is_working) {
                assert!(begun.elapsed() < Duration::from_secs(20), "the turn does not end");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    }

    fn reference() -> Value {
        json!({"principalId": "p1", "botId": "ada", "eventId": "e1", "requestId": "r1", "conversationId": "c1", "threadId": "t1", "requestMessageId": "m1"})
    }

    fn save(id: &str, revision: u32, title: &str, fields: Value) -> Value {
        let mut input = json!({"op": "save", "id": format!("todo-{id:0>12}"), "revision": revision, "title": title, "sharedWith": [], "remindAt": null});
        for (key, value) in fields.as_object().into_iter().flatten() {
            input.as_object_mut().unwrap().insert(key.clone(), value.clone());
        }
        input
    }

    #[tokio::test]
    async fn a_request_is_admitted_with_its_reference_and_nothing_else_can_carry_one() {
        let world = world();
        let from = json!({"kind": "agent", "name": "Agent A", "id": "p1"});
        let options = Map::from_iter([("from".to_owned(), from.clone()), ("notify".to_owned(), false.into())]);
        let sent = world.admission.send(&world.ws, "chat", "@Ada Check the totals", options, reference()).expect("a turn");
        let run = world.ws.read().run(sent.run.as_deref().expect("a run")).cloned().expect("the run is saved");
        assert_eq!(run.extra.at("inbox"), &reference());
        assert_eq!(run.extra.at("agentOrigin").text("name"), Some("Agent A"));
        sent.finished().await.unwrap();
        world.quiet().await;
        assert_ne!(world.ws.read().run(&run.id).unwrap().status, "Working");

        // An app's own options never carry the admission.
        let forged = Map::from_iter([("inbox".to_owned(), reference())]);
        let sent = world.engine.submit(&world.ws, "chat", "Hello", forged).expect("a turn");
        let own = world.ws.read().run(sent.run.as_deref().expect("a run")).cloned().expect("the run is saved");
        assert!(own.extra.at("inbox").is_null(), "{:?}", own.extra);
        world.quiet().await;
    }

    #[tokio::test]
    async fn a_gone_engine_or_unset_board_refuses_before_anything_is_written() {
        let world = world();
        let sent = Admitting(Weak::new()).send(&world.ws, "chat", "@Ada Hi", Map::new(), reference());
        assert_eq!(sent.err().map(|error| error.to_string()), Some("Botkins is closing".into()));
        assert!(world.ws.read().chat("chat").unwrap().messages.is_empty());

        let before = world.rows();
        let unset = Making(Arc::default()).make(&mut world.ws.write(), "Total the invoices", "ada");
        assert_eq!(unset.err().map(|error| error.to_string()), Some("Botkins is closing".into()));
        let gone = Making(Arc::new(OnceLock::from(Weak::new()))).make(&mut world.ws.write(), "Total the invoices", "ada");
        assert_eq!(gone.err().map(|error| error.to_string()), Some("Botkins is closing".into()));
        assert!(world.board().is_empty());
        assert_eq!(world.rows(), before);
    }

    #[tokio::test]
    async fn a_to_do_given_to_a_bot_becomes_one_ready_task() {
        let world = world();
        let shown = world.todo(save("1", 0, "  Total the invoices ", json!({"assignTo": "ada"}))).await.expect("the to-do is saved");
        let board = world.board();
        assert_eq!(board.len(), 1);
        let task = &board[0];
        assert_eq!(task.text("title"), Some("Total the invoices"));
        assert_eq!(task.text("botId"), Some("ada"));
        assert_eq!(task.text("status"), Some("ready"));
        assert_eq!(task.text("review"), Some("person"));
        assert_eq!(task.text("createdBy"), Some("person"));
        assert!(task.at("pipelineId").is_null() && task.at("kind").is_null());
        let item = &shown.list("items")[0];
        assert_eq!(item.text("taskId"), task.text("id"));
        assert_eq!(item.text("assignedTo"), Some("ada"));
        assert_eq!(world.rows().as_array().map(Vec::len), Some(1));
        assert!(!world.tasks.is_closed());
    }

    #[tokio::test]
    async fn invalid_or_stale_requests_make_no_task_and_change_no_to_do() {
        let world = world();
        world.todo(save("1", 0, "Total the invoices", json!({"assignTo": "ada"}))).await.expect("the to-do is saved");
        let (tasks, rows) = (world.board(), world.rows());
        let refused = |result: Result<Value>| result.expect_err("refused").to_string();

        let unknown = world.todo(save("2", 0, "Ask someone", json!({"assignTo": "nobody"}))).await;
        assert_eq!(refused(unknown), "Choose available bots on this computer.");
        let again = world.todo(save("1", 1, "Total the invoices", json!({"assignTo": "ada"}))).await;
        assert_eq!(refused(again), "This to-do already has a task.");
        let stale = world.todo(save("3", 4, "Out of date", json!({"assignTo": "ada"}))).await;
        assert_eq!(refused(stale), "This to-do changed. Refresh your list and try again.");
        let unchecked = world.todo(save("4", 0, "   ", json!({"assignTo": "ada"}))).await;
        assert_eq!(refused(unchecked), "Invalid to-do. Check the title and access choices.");
        let mixed = world.todo(save("5", 0, "Share and assign", json!({"assignTo": "ada", "sharedWith": ["ada"]}))).await;
        assert_eq!(refused(mixed), "Invalid to-do. Check the title and access choices.");

        assert_eq!(world.board(), tasks);
        assert_eq!(world.rows(), rows);
    }
}

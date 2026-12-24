//! The state can be ahead of what the window was told changed: a message is sent, or a chat goes away, after the window took
//! the list of changes and before it looks at the state. What it then sends must still be what the shell can take.

mod common;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Map, Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_proto::shell::{BASE_GONE, Facts, Patch, Seen};
use bk_state::{Chat, Message, Run, State};
use bk_window::{Around, Sections, Sink};
use common::{World, world};
use parking_lot::Mutex;

type Moment = Box<dyn FnOnce() + Send>;

/// A computer on which something happens at the moment the window has taken the changes and hasn't looked at the state.
#[derive(Default)]
struct Between(Mutex<Option<Moment>>);

impl Around for Between {
    fn revision(&self) -> u64 {
        let moment = self.0.lock().take();
        if let Some(moment) = moment {
            moment();
        }
        0
    }
    fn invites(&self) -> HashMap<String, Vec<Value>> {
        HashMap::new()
    }
    fn typing(&self) -> Option<Value> {
        None
    }
    fn team(&self) -> Option<Value> {
        None
    }
    fn phones_revision(&self) -> i64 {
        0
    }
    fn local_name(&self) -> String {
        "This computer".to_owned()
    }
    fn server_id(&self) -> Option<String> {
        None
    }
    fn profile(&self, _: bool) -> Option<Value> {
        None
    }
    fn spaces(&self, _: Option<bool>) -> Option<Value> {
        None
    }
    fn has_admin_mode(&self) -> bool {
        false
    }
    fn cut(&self, parts: &Value) -> Result<Value> {
        Ok(parts.clone())
    }
    fn sections(&self, _: &State, _: &[Value]) -> Option<Sections> {
        None
    }
    fn inbox_actions(&self, _: &State, _: &Chat) -> Option<Vec<Value>> {
        None
    }
    fn external(&self, _: &Workspace, _: &Value) -> bool {
        false
    }
    fn rename_host(&self, _: &str) -> Result<String> {
        Err(Error::new("not here"))
    }
    fn start_pairing(&self) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("not here")) })
    }
    fn cancel_pairing(&self) {}
    fn qr(&self, _: &str) -> Value {
        Value::Null
    }
    fn devices(&self) -> Value {
        json!([])
    }
    fn screen_tab(&self, _: &Value, _: &Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("not here")) })
    }
}

/// A shell that takes a state as desktop/desktop/shell/state.mjs does: only one whose lists are whole.
#[derive(Default)]
struct Shell {
    held: Mutex<Map>,
    seq: Mutex<u64>,
    asked: AtomicUsize,
    refused: AtomicUsize,
    /// It takes no state at all.
    broken: bool,
}

impl Shell {
    fn take(&self, patch: &Patch) -> Result<()> {
        let mut held = self.held.lock();
        let mut seq = self.seq.lock();
        if self.broken || patch.base != 0 && patch.base != *seq {
            return Err(Error::coded(BASE_GONE, "it builds on another state"));
        }
        let mut next = if patch.base == 0 { Map::new() } else { held.clone() };
        next.extend(patch.set.clone());
        for name in &patch.gone {
            next.shift_remove(name);
        }
        for (name, list) in &patch.lists {
            let had = next.get(name).map(|rows| rows.as_array().cloned().unwrap_or_default());
            let mut rows: Vec<(String, Value)> =
                had.clone().unwrap_or_default().into_iter().map(|row| (row.text("id").unwrap_or_default().to_owned(), row)).collect();
            for item in list.list("items") {
                let mut item = item.clone();
                // The messages of the open chat come as edits. Which ones there are is all that these tests look at.
                if let Some(edits) = item.as_object_mut().and_then(|item| item.shift_remove("edits")) {
                    item["messages"] = edits.as_array().into_iter().flatten().map(|edit| edit.at("message").clone()).collect();
                }
                let id = item.text("id").unwrap_or_default().to_owned();
                match rows.iter_mut().find(|(known, _)| *known == id) {
                    Some(row) => row.1 = item,
                    None => rows.push((id, item)),
                }
            }
            let order = if list.has("order") {
                list.texts("order").into_iter().map(str::to_owned).collect()
            } else {
                rows.iter().map(|row| row.0.clone()).collect::<Vec<_>>()
            };
            if !list.has("order") && had.is_none_or(|had| had.len() != rows.len()) {
                return Err(Error::coded(BASE_GONE, format!("the list {name} is incomplete")));
            }
            let whole: Option<Vec<Value>> = order.iter().map(|id| rows.iter().find(|(known, _)| known == id).map(|row| row.1.clone())).collect();
            let Some(whole) = whole else { return Err(Error::coded(BASE_GONE, format!("the list {name} is incomplete"))) };
            next.insert(name.clone(), Value::Array(whole));
        }
        *held = next;
        *seq = patch.seq;
        Ok(())
    }

    fn rows(&self, list: &str) -> Vec<Value> {
        self.held.lock().get(list).and_then(Value::as_array).cloned().unwrap_or_default()
    }

    fn row(&self, list: &str, id: &str) -> Value {
        self.rows(list).into_iter().find(|row| row.text("id") == Some(id)).unwrap_or_default()
    }

    fn ids(&self, list: &str) -> Vec<String> {
        self.rows(list).iter().map(|row| row.text("id").unwrap_or_default().to_owned()).collect()
    }

    async fn until(&self, what: &str, fits: impl Fn(&Self) -> bool) {
        for _ in 0..1500 {
            if fits(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("{what}: not in time. Asked {}, refused {}.", self.asked.load(Ordering::Relaxed), self.refused.load(Ordering::Relaxed));
    }
}

#[async_trait]
impl Sink for Shell {
    async fn state(&self, patch: Patch) -> Result<()> {
        self.asked.fetch_add(1, Ordering::Relaxed);
        // The real one answers over a socket.
        tokio::task::yield_now().await;
        let taken = self.take(&patch);
        if taken.is_err() {
            self.refused.fetch_add(1, Ordering::Relaxed);
        }
        taken
    }

    async fn hot(&self, _: Value) {}

    async fn facts(&self, _: Facts) {}
}

fn work(id: &str, chat: &str) -> Run {
    Run { id: id.into(), chat_id: chat.into(), status: "Working".into(), time: 1, title: Some(format!("Work {id}")), ..Run::default() }
}

/// A window on a workspace with three chats and a bot that works in the first.
async fn shown() -> (World, Arc<Shell>, Arc<Between>) {
    let between = Arc::new(Between::default());
    let world = world(3, 1, between.clone(), |_| {});
    world.ws.write().add_run(work("first", "chat-0"));
    let shell = Arc::new(Shell::default());
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let (windows, sink) = (world.windows.clone(), shell.clone() as Arc<dyn Sink>);
    tokio::spawn(async move { windows.run(sink).await });
    shell.until("the state", |shell| shell.ids("runs") == ["first"] && shell.rows("chats").len() == 3).await;
    (world, shell, between)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_sent_while_another_bot_works_leaves_the_window_whole() {
    let (world, shell, between) = shown().await;
    // The first bot says something. The window takes that, and before it looks a person sends a message in another chat.
    let ws = world.ws.clone();
    *between.0.lock() = Some(Box::new(move || ws.write().add_run(work("second", "chat-1"))));
    world.ws.write().run_mut("first").unwrap().title = Some("Further on".into());
    shell.until("both", |shell| shell.ids("runs") == ["second", "first"] && shell.row("runs", "first").text("title") == Some("Further on")).await;
    assert_eq!((shell.row("runs", "first").text("chatId"), shell.row("runs", "second").text("chatId")), (Some("chat-0"), Some("chat-1")));
    assert_eq!(shell.refused.load(Ordering::Relaxed), 0, "every state could be taken");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_in_a_chat_is_shown_when_another_chat_comes_or_goes_at_that_moment() {
    let words = |shell: &Shell, chat: &str| shell.row("chats", chat).list("messages").last().and_then(|message| message.text("text")).map(str::to_owned);
    let moments: [fn(&mut State); 2] = [
        |state| state.add_chat(Chat { id: "new".into(), bot_id: "bot-1".into(), time: 9_000, ..Chat::default() }),
        |state| {
            state.remove_chat("chat-0");
        },
    ];
    for moment in moments {
        let (world, shell, between) = shown().await;
        let ws = world.ws.clone();
        *between.0.lock() = Some(Box::new(move || moment(&mut ws.write())));
        // The last one: with a chat gone before it, its old place is past the end.
        world.ws.write().chat_mut("chat-2").unwrap().messages.push(Message::new("user", "Hello there", 5_000));
        shell.until("the message", |shell| words(shell, "chat-2").as_deref() == Some("Hello there")).await;
        shell.until("the other chat", |shell| shell.ids("chats").len() != 3).await;
        assert_eq!(shell.refused.load(Ordering::Relaxed), 0);
    }
}

/// A state the shell never takes is a mistake of one of them. It must not keep the computer busy, nor hold up what the page asks.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shell_that_takes_no_state_is_not_sent_it_without_end() {
    let world = world(1, 1, Arc::new(Between::default()), |_| {});
    let shell = Arc::new(Shell { broken: true, ..Shell::default() });
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let (windows, sink) = (world.windows.clone(), shell.clone() as Arc<dyn Sink>);
    tokio::spawn(async move { windows.run(sink).await });
    shell.until("a refusal", |shell| shell.refused.load(Ordering::Relaxed) > 0).await;
    let asked = tokio::time::timeout(Duration::from_secs(5), world.windows.whole()).await.expect("an answer");
    assert!(asked.is_err(), "the page is told that it has no state");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let times = shell.asked.load(Ordering::Relaxed);
    assert!(times <= 6, "it was sent {times} times");
}

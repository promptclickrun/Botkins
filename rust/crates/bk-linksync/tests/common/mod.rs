//! A device on a workspace whose bots answer from a script.

// Each test file uses its own part of this.
#![allow(dead_code)]

#[path = "../../../bk-engine/tests/common/mod.rs"]
pub mod host;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Value, js, json, now_ms};
use bk_core::{BoxFuture, Marks};
use bk_linksync::{
    inbox::Inbox,
    parts::{Build, Parts},
    session::Session,
    side::{Principal, Side},
    sync::{Asking, LinkSync, Push, Via},
};
use host::Host;
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// The Link's own side: a phone of the owner's, and whoever else a test puts in.
pub struct Desk {
    pub team: Mutex<Arc<Value>>,
    pub people: Mutex<HashMap<String, Principal>>,
    changes: watch::Sender<u64>,
    /// The spaces it was told of last.
    pub spaces: Mutex<Vec<Value>>,
}

impl Default for Desk {
    fn default() -> Self {
        let people = HashMap::from([("phone".to_owned(), Principal::owner(true))]);
        Self {
            team: Mutex::new(Arc::new(json!({"members": [], "groups": [], "roles": [], "chats": {}}))),
            people: Mutex::new(people),
            changes: watch::channel(1).0,
            spaces: Mutex::default(),
        }
    }
}

impl Desk {
    pub fn change(&self, team: Value) {
        *self.team.lock() = Arc::new(team);
        self.changes.send_modify(|number| *number += 1);
    }
}

impl Side for Desk {
    fn principal(&self, device: &str) -> Option<Principal> {
        self.people.lock().get(device).cloned()
    }

    fn device_kind(&self, _device: &str) -> Option<String> {
        Some("phone".into())
    }

    fn spaces_seen(&self, records: &[Value]) {
        *self.spaces.lock() = records.to_vec();
    }

    fn team(&self) -> Arc<Value> {
        self.team.lock().clone()
    }

    fn revision(&self) -> u64 {
        *self.changes.borrow()
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    fn part(&self, name: &str) -> Value {
        match name {
            "meta" => json!({"name": "Test"}),
            "team" => (*self.team()).clone(),
            _ => Value::Null,
        }
    }
}

pub struct Link {
    pub host: Host,
    pub desk: Arc<Desk>,
    pub sync: Arc<LinkSync>,
}

pub fn link(host: Host) -> Link {
    let desk = Arc::new(Desk::default());
    let sync = LinkSync::new(host.ws.clone(), host.engine.clone(), desk.clone(), "e".into(), inbox(&host.ws));
    tokio::spawn(sync.clone().run());
    Link { host, desk, sync }
}

/// The cards of all messages, read on a thread that may wait.
pub fn inbox(ws: &bk_core::Workspace) -> Inbox {
    std::thread::scope(|threads| threads.spawn(|| Inbox::load(ws.store())).join()).expect("no panic").unwrap()
}

/// All parts as they are made from nothing.
pub fn fresh(host: &Host, desk: &Desk, watching: &[&str]) -> Parts {
    let mut parts = Parts::new("fresh".into(), inbox(&host.ws));
    build(&mut parts, host, desk, Marks::default(), watching);
    parts
}

pub fn build(parts: &mut Parts, host: &Host, desk: &Desk, marks: Marks, watching: &[&str]) {
    let watched: std::collections::HashSet<String> = watching.iter().map(|id| (*id).to_owned()).collect();
    parts.build(&Build {
        ws: &host.ws,
        engine: &host.engine,
        side: desk,
        marks,
        watching: watched.clone(),
        reasoning: watched,
        pages: std::collections::HashSet::new(),
    });
}

/// A phone that keeps what it is sent, as the app does.
pub struct Phone {
    pub link: Arc<LinkSync>,
    pub session: Arc<Session>,
    pub seq: AtomicU64,
    pub versions: Value,
    pub parts: HashMap<String, Value>,
    /// Of each chat that is looked at: the id of the text, the reply and the thoughts.
    pub texts: HashMap<String, (String, String, String)>,
    pub watching: Vec<String>,
    pub via: Via,
}

impl Phone {
    pub fn new(link: &Link, device: &str, watching: &[&str]) -> Self {
        let session = link.sync.session(&format!("session-{device}"), device);
        Self {
            link: link.sync.clone(),
            session,
            seq: AtomicU64::new(0),
            versions: json!({}),
            parts: HashMap::new(),
            texts: HashMap::new(),
            watching: watching.iter().map(|id| (*id).to_owned()).collect(),
            via: Via::Direct,
        }
    }

    pub fn asking(&self, gone: CancellationToken) -> Asking {
        Asking { session: self.session.clone(), seq: Some(self.seq.fetch_add(1, Ordering::SeqCst) + 1), via: self.via, gone }
    }

    pub fn request(&self, wait: i64) -> Value {
        let cursors: Value = self
            .texts
            .iter()
            .map(|(chat, (id, stream, thinking))| (chat.clone(), json!({"id": id, "stream": js::len(stream), "thinking": js::len(thinking)})))
            .collect::<bk_base::Map>()
            .into();
        json!({
            "epoch": "e", "have": self.versions, "watch": self.watching, "wait": wait, "appends": cursors, "text": "chunks",
            "chatSummaries": "delta", "chatPages": "delta", "runSummaries": "delta", "runSteps": "delta", "steps": "light",
        })
    }

    /// Asks once, and takes what comes. True when there was something.
    pub async fn sync(&mut self, wait: i64) -> bool {
        let request = self.request(wait);
        let answer = self.link.sync(self.asking(CancellationToken::new()), &request).await.unwrap();
        self.take(&answer)
    }

    pub fn take(&mut self, answer: &str) -> bool {
        let answer: Value = serde_json::from_str(answer).unwrap();
        assert_eq!(answer.text("epoch"), Some("e"));
        let parts = answer.at("parts").as_object().unwrap();
        if answer.at("v").is_null() && answer.get("versionChanges").is_none() {
            assert!(parts.is_empty());
            return false;
        }
        for (name, part) in parts {
            if let Some(chat) = name.strip_prefix("text:") {
                self.read(chat, part);
                continue;
            }
            let held = self.parts.remove(name).unwrap_or_default();
            self.parts.insert(name.clone(), applied(name, held, self.versions.at(name), part));
        }
        match answer.at("v").as_object() {
            Some(versions) => {
                self.parts.retain(|name, _| versions.contains_key(name));
                self.versions = Value::Object(versions.clone());
            }
            None => {
                for (name, version) in answer.at("versionChanges").as_object().unwrap() {
                    self.versions.put(name, version.clone());
                }
            }
        }
        true
    }

    fn read(&mut self, chat: &str, delta: &Value) {
        if delta.is_null() {
            self.texts.remove(chat);
            return;
        }
        let id = delta.text("id").unwrap().to_owned();
        let held = self.texts.entry(chat.to_owned()).or_default();
        if held.0 != id {
            *held = (id, String::new(), String::new());
        }
        for (key, text) in [("stream", &mut held.1), ("thinking", &mut held.2)] {
            let from = usize::try_from(delta.at(key).whole("from").unwrap()).unwrap();
            assert!(from <= js::len(text), "a gap in {key}");
            *text = js::head(text, from).to_owned() + delta.at(key).text("add").unwrap();
        }
    }

    /// The reply it shows in a chat.
    pub fn reply(&self, chat: &str) -> &str {
        self.texts.get(chat).map_or("", |text| &text.1)
    }

    /// Every message it has of a chat.
    pub fn said(&self, chat: &str) -> Vec<String> {
        let page = self.parts.get(&format!("chat:{chat}")).cloned().unwrap_or_default();
        page.list("messages").iter().map(|message| message.text("text").unwrap_or_default().to_owned()).collect()
    }
}

/// Puts a patch on what is held, as the phone app does.
fn applied(name: &str, held: Value, base: &Value, part: &Value) -> Value {
    let Some(kind) = part.as_object().and_then(|patch| patch.get("patch")).and_then(Value::as_str) else { return part.clone() };
    assert_eq!(part.at("base"), base, "{name}: a patch on another version");
    match kind {
        "chats" | "summaries" => patched(held.as_array().cloned().unwrap(), part).into(),
        "steps" => {
            assert_eq!(held.at("id"), part.at("run"));
            let steps = patched(held.list("steps").to_vec(), part);
            let mut run = if part.at("metadata").is_object() { part.at("metadata").clone() } else { held };
            run.drop_field("steps");
            run.put("steps", steps);
            run
        }
        "chat" => {
            let place = |value: &Value, key: &str| usize::try_from(value.whole(key).unwrap()).unwrap();
            let mut page = held;
            let (from, before) = (place(part, "from"), place(&page, "from"));
            let mut messages = page.list("messages").to_vec();
            for set in part.list("set") {
                messages[place(set, "at") - before] = set.at("message").clone();
            }
            messages.extend(part.list("append").iter().cloned());
            messages.drain(..from - before);
            page.put("from", from);
            page.put("total", place(part, "total"));
            assert_eq!(from + messages.len(), place(part, "total"));
            page.put("messages", messages);
            let runs = patched(page.list("runs").to_vec(), part.at("runs"));
            page.put("runs", runs);
            for key in ["todos", "pane"] {
                if let Some(value) = part.get(key) {
                    page.set(key, Some(value.clone()).filter(|value| !value.is_null()));
                }
            }
            page
        }
        other => panic!("{name}: an unknown patch, {other}"),
    }
}

fn patched(mut rows: Vec<Value>, patch: &Value) -> Vec<Value> {
    rows.retain(|row| !patch.list("remove").contains(row.at("id")));
    for row in patch.list("set") {
        match rows.iter_mut().find(|held| held.at("id") == row.at("id")) {
            Some(held) => *held = row.clone(),
            None => rows.push(row.clone()),
        }
    }
    if let Some(order) = patch.get("order").and_then(Value::as_array) {
        assert_eq!(order.len(), rows.len());
        rows.sort_by_key(|row| order.iter().position(|id| id == row.at("id")).unwrap());
    }
    rows
}

/// A way on which pieces are kept, and which can stop.
#[derive(Default)]
pub struct Wire {
    pub sent: Mutex<Vec<(i64, String, bool)>>,
    pub stopped: AtomicBool,
    pub moves: tokio::sync::Notify,
}

impl Wire {
    pub fn count(&self) -> usize {
        self.sent.lock().iter().filter(|(.., news)| *news).count()
    }

    pub fn go_on(&self) {
        self.stopped.store(false, Ordering::SeqCst);
        self.moves.notify_waiters();
    }
}

impl Push for Wire {
    fn is_ready(&self) -> bool {
        !self.stopped.load(Ordering::SeqCst)
    }

    fn ready(&self) -> BoxFuture<()> {
        // It looks again by itself: a test is no place to lose a notice.
        Box::pin(tokio::time::sleep(Duration::from_millis(5)))
    }

    fn send(&self, text: String, news: bool) {
        self.sent.lock().push((now_ms(), text, news));
    }

    fn pressure(&self) -> f64 {
        0.0
    }
}

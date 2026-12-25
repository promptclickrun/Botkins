//! What the golden tests share: the cases the JavaScript answered, and how they are replayed.
#![allow(dead_code)]

use std::{collections::HashMap, path::PathBuf};

use bk_base::{Json, Map, Value};
use bk_core::people::ChatPeople;
use bk_memory::ground::Ground;
use bk_state::{Bot, Chat, Doc, List, Message, Run};

/// A workspace for memory made of JSON.
pub struct World {
    pub dir: PathBuf,
    pub chats: List<Chat>,
    pub runs: Vec<Run>,
    pub bots: Vec<Bot>,
    pub settings: Value,
    pub invited: HashMap<String, Vec<String>>,
}

impl World {
    pub fn new(spec: &Value, dir: PathBuf) -> Self {
        let chats = spec
            .list("chats")
            .iter()
            .map(|chat| {
                let mut map = chat.as_object().cloned().unwrap_or_default();
                let messages = map.shift_remove("messages");
                let mut chat = Chat::from_map(map);
                for message in messages.iter().flat_map(|messages| messages.as_array().into_iter().flatten()) {
                    chat.messages.push(Message::from_map(message.as_object().cloned().unwrap_or_default()));
                }
                chat
            })
            .collect();
        let runs = spec.list("runs").iter().map(|run| Run::from_map(run.as_object().cloned().unwrap_or_default())).collect();
        let bots = spec.list("bots").iter().map(|bot| Bot::from_map(bot.as_object().cloned().unwrap_or_default())).collect();
        let invited = spec
            .object("invited")
            .map(|invited| {
                invited
                    .iter()
                    .map(|(chat, people)| (chat.clone(), people.as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect()))
                    .collect()
            })
            .unwrap_or_default();
        Self { dir, chats, runs, bots, settings: spec.get("settings").cloned().unwrap_or_else(|| Value::Object(Map::new())), invited }
    }
}

impl Ground for World {
    fn dir(&self) -> &std::path::Path {
        &self.dir
    }
    fn chat(&self, id: &str) -> Option<&Chat> {
        self.chats.iter().find(|chat| chat.id == id)
    }
    fn chats(&self) -> &List<Chat> {
        &self.chats
    }
    fn run(&self, id: &str) -> Option<&Run> {
        self.runs.iter().find(|run| run.id == id)
    }
    fn bot(&self, id: &str) -> Option<&Bot> {
        self.bots.iter().find(|bot| bot.id == id)
    }
    fn bots(&self) -> &[Bot] {
        &self.bots
    }
    fn settings(&self) -> &Value {
        &self.settings
    }
    fn chat_people(&self, chat: &Chat) -> Option<ChatPeople> {
        Some(ChatPeople { created_by: chat.person().to_owned(), invited: self.invited.get(&chat.id).cloned().unwrap_or_default() })
    }
}

/// One case the JavaScript answered.
pub struct Case {
    pub f: String,
    pub a: Vec<Value>,
    pub r: Option<Value>,
    pub err: Option<String>,
}

pub fn cases(name: &str) -> Vec<Case> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let list: Vec<Value> = serde_json::from_str(&text).expect("golden is JSON");
    list.into_iter()
        .map(|case| Case {
            f: case.text("f").unwrap_or_default().to_owned(),
            a: case.list("a").to_vec(),
            r: case.get("r").cloned(),
            err: case.text("err").map(str::to_owned),
        })
        .collect()
}

/// Replays every case with `run`, which gives what the Rust code answers (or its error), and fails with the first mismatches.
pub fn replay(name: &str, mut run: impl FnMut(&Case) -> Option<Result<Value, String>>) {
    let mut bad = Vec::new();
    let mut count = 0;
    for case in cases(name) {
        let Some(got) = run(&case) else {
            bad.push(format!("{}: no such function", case.f));
            continue;
        };
        count += 1;
        let want = match (&case.err, &case.r) {
            (Some(err), _) => Err(err.clone()),
            (None, Some(r)) => Ok(r.clone()),
            (None, None) => Ok(Value::Null),
        };
        if got != want {
            bad.push(format!(
                "{} {}\n   want {}\n   got  {}",
                case.f,
                serde_json::to_string(&case.a).unwrap_or_default().chars().take(300).collect::<String>(),
                show(&want),
                show(&got)
            ));
        }
    }
    assert!(bad.is_empty(), "{} of {count} cases differ:\n{}", bad.len(), bad.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
}

fn show(result: &Result<Value, String>) -> String {
    match result {
        Ok(value) => serde_json::to_string(value).unwrap_or_default().chars().take(400).collect(),
        Err(error) => format!("error: {error}"),
    }
}

pub fn text(args: &[Value], at: usize) -> &str {
    args.get(at).and_then(Value::as_str).unwrap_or_default()
}

pub fn ok<T: Into<Value>>(value: T) -> Option<Result<Value, String>> {
    Some(Ok(value.into()))
}

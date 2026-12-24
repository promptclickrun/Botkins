//! Shared by the tests that replay what the JavaScript answered (`tests/golden/*.json`).
#![allow(dead_code)]

use std::path::PathBuf;

use bk_base::Value;

/// One golden file (`tests/golden/<name>.json.gz`, compressed: the files are large and only ever read here).
pub fn golden_value(name: &str) -> Value {
    use std::io::Read;
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json.gz"));
    let file = std::fs::File::open(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let mut text = String::new();
    flate2::read::GzDecoder::new(file).read_to_string(&mut text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// The cases of one golden file.
pub fn golden(name: &str) -> Vec<Value> {
    match golden_value(name) {
        Value::Array(cases) => cases,
        other => panic!("{name} is not a list: {other:?}"),
    }
}

/// Compares two JSON values the way JSON.parse would see them: numbers by value.
pub fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(key, a)| b.get(key).is_some_and(|b| same(a, b))) && a.keys().eq(b.keys()),
        _ => left == right,
    }
}

/// Fails with both values shown when they differ.
#[track_caller]
pub fn check(case: &str, got: &Value, want: &Value) {
    assert!(same(got, want), "{case}\n  got:  {got}\n  want: {want}");
}

use std::sync::Arc;

use bk_base::{Json, Map};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Chat, Doc, Message, Rows};
use tokio_util::sync::CancellationToken;

/// A workspace in a temporary folder.
pub struct World {
    pub ws: Arc<Workspace>,
    pub dir: tempfile::TempDir,
}

impl World {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        Self { ws, dir }
    }

    /// Puts chats given as JSON (with their `messages`) into the workspace.
    pub fn chats(&self, chats: &[Value]) {
        let mut state = self.ws.write();
        for chat in chats {
            let mut fields: Map = chat.as_object().cloned().unwrap_or_default();
            let messages = fields.shift_remove("messages");
            let mut made = Chat::from_map(fields);
            if let Some(list) = messages.as_ref().and_then(Value::as_array) {
                made.messages = Rows::from(list.iter().filter_map(|message| message.as_object().cloned()).map(Message::from_map).collect::<Vec<_>>());
            }
            state.push_chat(made);
        }
    }
}

/// Replaces `from` by `to` wherever a JSON text holds the string.
pub fn rename_ids(value: &Value, pairs: &[(String, String)]) -> Value {
    let mut text = value.to_string();
    for (from, to) in pairs {
        text = text.replace(&Value::String(from.clone()).to_string(), &Value::String(to.clone()).to_string());
    }
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

/// `Value::at` as a free function for tests that hold an option.
pub fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.at(key)
}

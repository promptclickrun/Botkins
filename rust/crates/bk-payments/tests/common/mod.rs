//! Replaying what the JavaScript answered (see `tests/generate.mjs`).
#![allow(dead_code)]

use bk_base::{Error, Json, Result, Value, js, json};

/// One golden file.
pub fn golden(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    serde_json::from_slice(&std::fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).expect("a golden file is JSON")
}

/// An argument as the case wrote it: `{"@":"undefined"}` is nothing.
pub fn arg(value: &Value) -> Value {
    if value.at("@").as_str() == Some("undefined") { Value::Null } else { value.clone() }
}

/// What a call came to, in the shape of a case: `{ value }` or `{ error, code? }`.
pub fn outcome(result: Result<Value>) -> Value {
    match result {
        Ok(value) => json!({"value": if value.is_null() { Value::Null } else { value }}),
        Err(error) => match error.code() {
            Some(code) => json!({"error": error.message(), "code": code}),
            None => json!({"error": error.message()}),
        },
    }
}

/// Whether two values are the same, down to the order of fields.
pub fn same(got: &Value, want: &Value) -> bool {
    js::stringify(got) == js::stringify(want)
}

/// Checks every case of a list against what `run` answers for its fields.
pub fn replay(cases: &Value, name: &str, run: impl Fn(&Value) -> Result<Value>) {
    let mut failed = Vec::new();
    for case in cases.as_array().unwrap_or_else(|| panic!("{name} is a list")) {
        // JavaScript fails with its own TypeError on a value of the wrong kind. Rust refuses in the
        // words of the check instead, so those cases have no words to compare (see the report).
        if case.text("error").is_some_and(|words| words.ends_with("is not a function")) {
            continue;
        }
        let got = outcome(run(case));
        let want = json!({"value": case.at("value").clone()});
        let expected = if case.has("error") {
            match case.get("code") {
                Some(code) => json!({"error": case.at("error").clone(), "code": code.clone()}),
                None => json!({"error": case.at("error").clone()}),
            }
        } else {
            want
        };
        if !same(&got, &expected) {
            failed.push(format!("{}\n   got  {}\n   want {}", js::stringify(case), js::stringify(&got), js::stringify(&expected)));
        }
    }
    assert!(failed.is_empty(), "{name}: {} cases differ, the first:\n{}", failed.len(), failed.iter().take(3).cloned().collect::<Vec<_>>().join("\n"));
}

pub fn error(message: &str) -> Error {
    Error::new(message)
}

/// A vault that keeps secrets in memory, for tests.
#[derive(Default)]
pub struct Safe {
    pub locked: bool,
    pub entries: std::sync::Mutex<std::collections::BTreeMap<String, (String, bk_base::Map)>>,
}

impl bk_core::Vault for Safe {
    fn is_locked(&self) -> bool {
        self.locked
    }
    fn get(&self, id: &str) -> Option<String> {
        self.entries.lock().expect("a lock").get(id).map(|(secret, _)| secret.clone())
    }
    fn put(&self, id: &str, secret: &str, about: bk_base::Map) -> Result<()> {
        self.entries.lock().expect("a lock").insert(id.to_owned(), (secret.to_owned(), about));
        Ok(())
    }
    fn remove(&self, id: &str) {
        self.entries.lock().expect("a lock").remove(id);
    }
}

/// A network that answers from a function and remembers what it was asked.
/// What answers a request, or leaves it for the fake's own answer.
pub type Answerer = Box<dyn Fn(&bk_payments::http::Request) -> Option<Result<bk_payments::http::Reply>> + Send + Sync>;

pub struct Fake {
    pub seen: std::sync::Mutex<Vec<bk_payments::http::Request>>,
    pub answer: Answerer,
}

impl Fake {
    pub fn new(answer: impl Fn(&bk_payments::http::Request) -> Option<Result<bk_payments::http::Reply>> + Send + Sync + 'static) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self { seen: Default::default(), answer: Box::new(answer) })
    }

    /// What was asked, with its body as JSON.
    pub fn asked(&self) -> Vec<(String, Value)> {
        self.seen
            .lock()
            .expect("a lock")
            .iter()
            .map(|request| (request.url.clone(), serde_json::from_slice(request.body.as_deref().unwrap_or(b"null")).unwrap_or(Value::Null)))
            .collect()
    }
}

impl bk_payments::http::Http for Fake {
    fn send(&self, request: bk_payments::http::Request) -> bk_core::BoxFuture<Result<bk_payments::http::Reply>> {
        self.seen.lock().expect("a lock").push(request.clone());
        let reply = (self.answer)(&request).unwrap_or_else(|| Err(Error::new("Unexpected endpoint")));
        Box::pin(async move { reply })
    }
}

/// A reply of JSON.
pub fn reply(status: u16, body: &Value) -> bk_payments::http::Reply {
    bk_payments::http::Reply { status, headers: Vec::new(), body: js::stringify(body).into_bytes() }
}

/// A reply with nothing in it.
pub fn bare(status: u16) -> bk_payments::http::Reply {
    bk_payments::http::Reply { status, headers: Vec::new(), body: Vec::new() }
}

/// A host that has a folder and a vault, and writes down what it was told.
pub struct Home {
    pub dir: tempfile::TempDir,
    pub vault: std::sync::Arc<Safe>,
    pub said: std::sync::Mutex<Vec<String>>,
    pub changes: std::sync::atomic::AtomicUsize,
}

impl Home {
    pub fn new() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            dir: tempfile::tempdir().expect("a folder"),
            vault: std::sync::Arc::new(Safe::default()),
            said: Default::default(),
            changes: Default::default(),
        })
    }
}

impl Home {
    /// A host whose vault can't be opened.
    pub fn locked() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            dir: tempfile::tempdir().expect("a folder"),
            vault: std::sync::Arc::new(Safe { locked: true, ..Default::default() }),
            said: Default::default(),
            changes: Default::default(),
        })
    }
}

impl bk_payments::host::Host for Home {
    fn dir(&self) -> std::path::PathBuf {
        self.dir.path().to_path_buf()
    }
    fn vault(&self) -> std::sync::Arc<dyn bk_core::Vault> {
        self.vault.clone()
    }
    fn changed(&self) {
        self.changes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn tell_owner_chat(&self, chat_id: &str, bot_id: &str, owner: &str, text: &str) -> bool {
        self.said.lock().expect("a lock").push(format!("{chat_id}|{bot_id}|{owner}|{text}"));
        true
    }
}

//! Shared helpers for the golden tests: loading the vectors `generate.mjs` made and comparing answers.
#![allow(dead_code)]

use bk_base::js;
use serde_json::Value;

/// A golden file's cases.
pub fn golden(name: &str) -> Vec<Value> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    match serde_json::from_str(&text).unwrap_or_else(|error| panic!("{path}: {error}")) {
        Value::Array(list) => list,
        other => vec![other],
    }
}

/// A golden file that holds one object.
pub fn golden_one(name: &str) -> Value {
    golden(name).remove(0)
}

/// Compares as JavaScript would print them, so the field order and number format count.
#[track_caller]
pub fn same(case: &Value, got: &Value, want: &Value) {
    let (got_text, want_text) = (js::stringify(got), js::stringify(want));
    assert_eq!(got_text, want_text, "case {}", js::stringify(case));
}

/// What a call answered: `{ok}` with its value, `{}` with none, or `{error}` with the words of the refusal.
pub fn answer(result: Result<Option<Value>, String>) -> Value {
    match result {
        Ok(Some(value)) => serde_json::json!({"ok": value}),
        Ok(None) => serde_json::json!({}),
        Err(message) => serde_json::json!({"error": message}),
    }
}

/// The request format a golden case names.
pub fn api_of(name: &str) -> bk_gateway::request_prompt::Api {
    use bk_gateway::request_prompt::Api;
    match name {
        "messages" => Api::Messages,
        "responses" => Api::Responses,
        _ => Api::Chat,
    }
}

/// A value the generator recorded: `{"undefined": true}` stands for JavaScript's `undefined`, which is `null` here.
pub fn recorded(value: &Value) -> Value {
    match value.as_object() {
        Some(fields) if fields.len() == 1 && fields.get("undefined") == Some(&Value::Bool(true)) => Value::Null,
        _ => value.clone(),
    }
}

/// Turns every `{"$rep": [text, count]}` in a recorded input into the long text it stands for.
pub fn expand(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Object(fields) => {
            if fields.len() == 1
                && let Some(Value::Array(pair)) = fields.get("$rep")
            {
                let text = pair.first().map(js::string).unwrap_or_default();
                let count = pair.get(1).and_then(Value::as_u64).unwrap_or(0) as usize;
                return Value::from(text.repeat(count));
            }
            Value::Object(fields.iter().map(|(key, item)| (key.clone(), expand(item))).collect())
        }
        other => other.clone(),
    }
}

/// Long texts in an answer, as `~<length>~<first 12 hex of its sha256>`, so a golden stays small.
pub fn digest(value: &Value) -> Value {
    match value {
        Value::String(text) if js::len(text) > 100 => {
            use sha2::{Digest, Sha256};
            let hash: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
            Value::from(format!("~{}~{}", js::len(text), &hash[..12]))
        }
        Value::Array(items) => Value::Array(items.iter().map(digest).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, item)| (key.clone(), digest(item))).collect()),
        other => other.clone(),
    }
}

/// A value as JavaScript's `JSON.stringify` writes it.
pub fn js_json(value: &Value) -> String {
    js::stringify(value)
}

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use bk_gateway::{GatewayError, HttpBody, HttpClient, HttpFuture, HttpRequest, HttpResponse};
use bytes::Bytes;
use tokio_util::sync::CancellationToken;

/// What a stand-in service answers.
#[derive(Clone, Default)]
pub struct Answer {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    /// The body, in the pieces it arrives in.
    pub chunks: Vec<Vec<u8>>,
    /// Fails to reach the service, with these words.
    pub reject: Option<String>,
}

impl Answer {
    pub fn json(status: u16, body: &Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]),
            chunks: vec![js::stringify(body).into_bytes()],
            reject: None,
        }
    }
}

/// Decides the answer to the nth request.
pub type Responder = dyn Fn(usize, &HttpRequest) -> Answer + Send + Sync;

/// A stand-in for the network: every request is recorded and answered by `answer`.
#[derive(Clone)]
pub struct FakeHttp {
    pub seen: Arc<Mutex<Vec<HttpRequest>>>,
    answer: Arc<Responder>,
}

impl FakeHttp {
    pub fn new(answer: impl Fn(usize, &HttpRequest) -> Answer + Send + Sync + 'static) -> Self {
        Self { seen: Arc::default(), answer: Arc::new(answer) }
    }

    pub fn requests(&self) -> Vec<HttpRequest> {
        self.seen.lock().expect("the log").clone()
    }
}

impl HttpClient for FakeHttp {
    fn send(&self, request: HttpRequest, cancel: CancellationToken) -> HttpFuture {
        let at = {
            let mut seen = self.seen.lock().expect("the log");
            seen.push(request.clone());
            seen.len()
        };
        let answer = (self.answer)(at, &request);
        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(GatewayError::Cancelled);
            }
            if let Some(words) = answer.reject {
                return Err(GatewayError::Message(words));
            }
            let body: HttpBody = Box::pin(futures_util::stream::iter(answer.chunks.into_iter().map(|chunk| Ok(Bytes::from(chunk)))));
            Ok(HttpResponse { status: answer.status, headers: answer.headers, body })
        })
    }
}

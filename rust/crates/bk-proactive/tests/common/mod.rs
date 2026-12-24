//! What the golden tests share: the cases the JavaScript answered, and how they are compared.
#![allow(dead_code)]

use std::sync::Mutex;

use bk_base::{Error, Json, Value, json};
use bk_proactive::util::Fut;
use bk_proactive::verifier::{PassCall, PassReply, PassRequest, Upkeep};

/// One case the JavaScript answered.
pub struct Case {
    pub f: String,
    pub a: Vec<Value>,
    pub r: Option<Value>,
    pub err: Option<String>,
    pub code: Option<String>,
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
            code: case.text("code").map(str::to_owned),
        })
        .collect()
}

/// Replays every case with `run`, which gives what the Rust code answers (or its error), and fails with the first mismatches.
pub fn replay(name: &str, mut run: impl FnMut(&Case) -> Option<Result<Value, String>>) -> usize {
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
    count
}

fn show(result: &Result<Value, String>) -> String {
    match result {
        Ok(value) => serde_json::to_string(value).unwrap_or_default().chars().take(500).collect(),
        Err(error) => format!("error: {error}"),
    }
}

/// An argument as text.
pub fn text(args: &[Value], at: usize) -> &str {
    args.get(at).and_then(Value::as_str).unwrap_or_default()
}

/// An argument as a whole number.
pub fn whole(args: &[Value], at: usize) -> i64 {
    args.get(at).and_then(Value::as_i64).unwrap_or_default()
}

/// An argument as JSON; a missing one is null.
pub fn arg(args: &[Value], at: usize) -> &Value {
    args.get(at).unwrap_or(&Value::Null)
}

/// An optional answer as JSON.
pub fn opt(value: Option<impl Into<Value>>) -> Value {
    value.map_or(Value::Null, Into::into)
}

pub const NOW: i64 = 1_797_876_000_000; // Date.UTC(2026, 11, 21, 18, 0)

pub fn facts() -> Vec<Value> {
    let hour = bk_base::time::iso(NOW - 3_600_000);
    vec![
        json!({"id": "live-aaaaaaaaaaaaaaaaaaaa", "kind": "live", "at": NOW - 60_000, "tool": "list_events", "text": ""}),
        json!({"id": "signal-bbbbbbbbbbbbbbbbbbbb", "kind": "signal", "at": NOW - 600_000, "occurredAt": hour, "key": "sig-1", "text": {"entity": "run", "status": "failed", "detail": "Build step timed out"}}),
        json!({"id": "memory-cccccccccccccccccccc", "kind": "memory", "at": NOW - 86_400_000, "text": "Prefers short messages"}),
    ]
}

pub fn result() -> Value {
    json!({
        "events": [
            {"id": "e1", "title": "Dentist visit", "start": "2026-12-22T09:00:00+01:00", "end": "2026-12-22T09:45:00+01:00", "tags": ["health", "teeth"]},
            {"id": "e2", "title": "Team sync", "start": "2026-12-22T14:00:00+01:00", "end": "2026-12-22T14:30:00+01:00", "tags": []},
        ],
        "total": 2,
        "owner": {"name": "Sam Doe"},
    })
}

pub fn meta() -> Value {
    json!({"serverId": "calendar-main", "serverType": "mcp", "operation": "list_events", "annotations": {"readOnlyHint": true}, "ownerRecordTypes": ["event"]})
}

/// The model of the test: it answers the replies it was given, in order, and keeps what it was asked.
pub struct Scripted {
    pub replies: Mutex<Vec<Value>>,
    pub calls: Mutex<Vec<Value>>,
    pub can_audit: Option<bool>,
    pub enabled: bool,
    pub model: bool,
}

impl Upkeep for Scripted {
    fn can_audit_delivery(&self, _bot_id: &str) -> Option<bool> {
        self.can_audit
    }
    fn enabled_for(&self, _bot_id: &str, _pass: &str) -> bool {
        self.enabled
    }
    fn resolve_model<'a>(&'a self, _bot_id: &'a str, _pass: &'a Value) -> Fut<'a, Result<Option<Value>, Error>> {
        Box::pin(async move { Ok(self.model.then(|| json!({"id": "model-1"}))) })
    }
    fn run_pass<'a>(&'a self, _call: &'a PassCall<'a>, request: &'a PassRequest) -> Fut<'a, Result<PassReply, Error>> {
        Box::pin(async move {
            self.calls.lock().expect("test lock").push(json!({
                "prompt": request.prompt,
                "instructions": request.instructions.chars().take(40).collect::<String>(),
                "schema": request.output_schema.is_some(),
                "max": request.max_output_tokens,
            }));
            let reply = {
                let mut replies = self.replies.lock().expect("test lock");
                if replies.is_empty() { None } else { Some(replies.remove(0)) }
            };
            let Some(reply) = reply else { return Err(Error::coded("NO_REPLY", "no reply")) };
            if let Some(thrown) = reply.get("throws") {
                let message = thrown.text("message").unwrap_or("failed");
                return Err(match thrown.text("code") {
                    Some(code) => Error::coded(code, message),
                    None if thrown.text("name") == Some("AbortError") => Error::coded("ABORT_ERR", message),
                    None => Error::new(message),
                });
            }
            Ok(PassReply { text: reply.text("text").map(str::to_owned), stop_reason: reply.text("stopReason").map(str::to_owned) })
        })
    }
}

/// A short fingerprint of a text, as the JavaScript makes it.
pub fn digest(text: &str) -> String {
    bk_memory::guard::sha256_hex(text).chars().take(20).collect()
}

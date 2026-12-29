//! The interpreter can mutate objects or fail while formatting. Capture a
//! bounded snapshot in Rust after dispatch and filtering, before resolving a
//! JavaScript promise. It is available only to the current native turn.
use super::*;
use std::{cell::RefCell, collections::BTreeMap};

tokio::task_local! {
    static EFFECTIVE: RefCell<Option<Value>>;
}

/// A pre-hook may rewrite an input. Retain only its scrubbed effective form.
pub(crate) fn effective(args: impl FnOnce() -> Value) {
    let _ = EFFECTIVE.try_with(|slot| slot.replace(Some(args())));
}

pub(super) struct Finished {
    pub id: u64,
    pub result: Result<String, String>,
    name: String,
    args: Value,
}

pub(super) async fn run(id: u64, name: String, args: Value, call: Caller, stop: CancellationToken, retain: bool) -> Finished {
    let snapshot = retain.then(|| args.clone());
    let work = call(name.clone(), args, stop);
    let (result, effective) = if retain {
        EFFECTIVE
            .scope(RefCell::new(None), async {
                let result = work.await;
                (result, EFFECTIVE.with(RefCell::take))
            })
            .await
    } else {
        (work.await, None)
    };
    Finished { id, name, args: effective.or(snapshot).unwrap_or_default(), result }
}

#[derive(Default)]
pub(super) struct History {
    // A sibling can finish out of order. Recovery uses dispatch order.
    calls: BTreeMap<u64, String>,
    bytes: usize,
}

fn decode(text: &str, batch: bool) -> Value {
    let mut value = serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned()));
    if batch && let Some(rows) = value.get_mut("results").and_then(Value::as_array_mut) {
        for entry in rows {
            if entry["ok"] == true
                && let Some(text) = entry["result"].as_str()
                && text.trim_start().starts_with(['[', '{'])
                && let Ok(inner) = serde_json::from_str::<Value>(text)
            {
                entry["result"] = inner;
            }
        }
    }
    value
}

impl History {
    pub fn record(&mut self, done: &Finished) {
        const RESERVED: usize = MAX_CALLS * 128 + MAX_FAILED_LOG + 256;
        let room = MAX_KEPT_BYTES.saturating_sub(self.bytes + RESERVED);
        let batch = done.name == "botkins_tool_call" && done.args["calls"].is_array();
        let mut row = json!({"name":done.name,"args":done.args});
        let mut truncated = false;
        match &done.result {
            Ok(text) if text.len() <= room => row["result"] = decode(text, batch),
            Ok(_) => truncated = true,
            Err(error) => row["error"] = bytes_of(error, MAX_FAILED_LOG).into(),
        }
        let mut serialized = row.to_string();
        if truncated || serialized.len() > room {
            row.as_object_mut().unwrap().remove("result");
            row["truncated"] = true.into();
            row["ok"] = done.result.is_ok().into();
            serialized = row.to_string();
            if serialized.len() > room {
                serialized = json!({"index":done.id,"truncated":true,"ok":done.result.is_ok()}).to_string();
            }
        }
        self.bytes += serialized.len() + 1;
        self.calls.insert(done.id, serialized);
    }

    pub fn failed(self, error: &str) -> Option<String> {
        if self.calls.is_empty() {
            return None;
        }
        let error = Value::String(bytes_of(error, MAX_FAILED_LOG).to_owned()).to_string();
        let error = if error.len() > MAX_FAILED_LOG { "null" } else { &error };
        let calls = self.calls.into_values().collect::<Vec<_>>().join(",");
        let kept = format!(r#"{{"error":{error},"calls":[{calls}]}}"#);
        (kept.len() <= MAX_KEPT_BYTES).then_some(kept)
    }
}

/// A single scoped, fully returned phone read can be passed straight to
/// synthesis if only its JS formatter failed. The wrapper still failed: this
/// does not assert that any other action or requested artifact succeeded.
pub(crate) fn agenda_after_failure(kept: &str) -> Option<Value> {
    let history: Value = serde_json::from_str(kept).ok()?;
    let [call] = history["calls"].as_array()?.as_slice() else { return None };
    let args = match call["name"].as_str()? {
        "botkins_phone_calendar_events" => &call["args"],
        "botkins_tool_call" if call["args"]["name"] == "phone_calendar_events" && !call["args"]["calls"].is_array() => &call["args"]["args"],
        _ => return None,
    };
    let result = &call["result"];
    if args["view"] == "details"
        || args.get("cursor").is_some()
        || call.get("error").is_some()
        || call["truncated"] == true
        || result["coverage"]["complete"] != true
        || result["sourceVersion"].as_str()?.is_empty()
        || result["coverage"]["expected"].as_array()?.is_empty()
        || result["coverage"]["expected"] != result["coverage"]["checked"]
        || !result["cursor"].is_null()
        || result["more"].as_u64().unwrap_or(0) != 0
        || result["truncated"] == true
    {
        return None;
    }
    let mut read = result.clone();
    let rows = read.get_mut("events")?.as_array_mut()?;
    for row in rows {
        // Use the Rust snapshot. Never use a mutable return value, an error
        // message, or a title that just looks like an instruction.
        for field in ["id", "occurrenceId", "calendarId", "start", "end", "title"] {
            if row[field].as_str()?.is_empty() {
                return None;
            }
        }
        row.as_object_mut()?.retain(|key, _| matches!(key.as_str(), "title" | "start" | "end" | "allDay" | "location" | "calendar" | "recurring"));
    }
    let compact = json!({"programStopped":true,"calendarRead":read,"omitted":["event identifiers"],"note":"Only the calendar read finished. Its identifiers are in previous.calls[0].result. Do not repeat the read."});
    (compact.to_string().len() <= MAX_OUTPUT_BYTES).then_some(compact)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_failed_program_can_report_a_complete_read_but_cannot_claim_an_artifact_or_effect() {
        let event = json!({"id":"item","occurrenceId":"a","calendarId":"c","start":"t","end":"u","title":"Coffee","notes":"private"});
        let call = json!({"name":"botkins_tool_call","args":{"name":"phone_calendar_events","args":{"view":"agenda"}},
            "result":{"sourceVersion":"v","events":[event],"coverage":{"expected":["c"],"checked":["c"],"complete":true}}});
        let original = json!({"error":"internal details","calls":[call.clone()]});
        let shown = agenda_after_failure(&original.to_string()).unwrap();
        assert_eq!(shown["programStopped"], true);
        assert_eq!(shown["calendarRead"]["events"][0]["title"], "Coffee");
        assert!(!shown.to_string().contains("internal details") && !shown.to_string().contains("private"));
        for (at, value) in [
            ("/calls/0/args/name", json!("phone_home_set")),
            ("/calls/0/args/args/view", json!("details")),
            ("/calls/0/result/coverage/complete", json!(false)),
            ("/calls/0/result/coverage/checked", json!([])),
            ("/calls/0/result/events/0/title", json!("x".repeat(MAX_OUTPUT_BYTES))),
            ("/calls", json!([call.clone(), call])),
        ] {
            let mut changed = original.clone();
            *changed.pointer_mut(at).unwrap() = value;
            assert_eq!(agenda_after_failure(&changed.to_string()), None, "{at}");
        }
    }
}

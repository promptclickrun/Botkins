//! Replays the golden vectors of the tool-result filter (`harness/botkins-results.mjs`).
mod common;

use std::sync::{Arc, Mutex};

use bk_gateway::results::{ResultFilter, ResultFilters, UNCHECKED_MESSAGE, filter_results};
use common::{api_of, golden, same};
use serde_json::{Value, json};

fn behave(name: &str, seen: Arc<Mutex<Vec<Value>>>) -> Option<ResultFilter> {
    if name == "none" {
        return None;
    }
    let name = name.to_owned();
    let filter: ResultFilter = Arc::new(move |result| {
        let mut entry = serde_json::Map::new();
        if let Some(id) = &result.id {
            entry.insert("id".into(), id.clone());
        }
        entry.insert("text".into(), result.text.clone().into());
        entry.insert("isLast".into(), result.is_last.into());
        if let Some(call) = &result.call {
            entry.insert("call".into(), json!({"name": call.name, "input": call.input}));
        }
        seen.lock().expect("the log").push(Value::Object(entry));
        let id = result.id.clone();
        let answer = match name.as_str() {
            "upper" => Some(result.text.to_uppercase()),
            "empty" => Some(String::new()),
            "mixed" if matches!(id.as_ref().and_then(Value::as_str), Some("t1" | "c1" | "k1")) => Some("ok".into()),
            _ => None,
        };
        Box::pin(async move { answer })
    });
    Some(filter)
}

#[tokio::test]
async fn filtering() {
    for case in golden("results-filter") {
        let mut body = case["i"]["body"].clone();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let filter = behave(case["i"]["filter"].as_str().unwrap_or(""), seen.clone());
        let got = match filter_results(&mut body, api_of(case["i"]["api"].as_str().unwrap_or("")), filter.as_ref()).await {
            Ok(count) => {
                let mut ok = json!({"count": count, "body": body});
                if filter.is_some() {
                    ok["seen"] = Value::Array(seen.lock().expect("the log").clone());
                }
                json!({"ok": ok})
            }
            Err(_) => json!({"error": UNCHECKED_MESSAGE}),
        };
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn registry() {
    let log = golden("results-registry");
    let registry = ResultFilters::default();
    let first: ResultFilter = Arc::new(|_| Box::pin(async { Some("1".into()) }));
    let second: ResultFilter = Arc::new(|_| Box::pin(async { Some("2".into()) }));
    let mut want = log.iter();
    let mut expect = |got: Value| {
        let case = want.next().expect("a recorded step");
        same(case, &got, &case["o"]);
    };
    expect(json!(registry.get("a").is_none()));
    registry.set("a", first.clone());
    registry.set("b", second.clone());
    expect(json!([registry.get("a").is_some_and(|got| Arc::ptr_eq(&got, &first)), registry.get("b").is_some_and(|got| Arc::ptr_eq(&got, &second))]));
    registry.delete("a", Some(&second));
    expect(json!(registry.get("a").is_some_and(|got| Arc::ptr_eq(&got, &first))));
    registry.delete("a", Some(&first));
    expect(json!(registry.get("a").is_none()));
    registry.delete("b", None);
    expect(json!(registry.get("b").is_none()));
}

//! What every golden test shares: reading a golden file and comparing what the Rust code gives with what
//! the JavaScript gave.

#![allow(dead_code)]

use bk_base::{Map, Value, js};

/// What the JavaScript did with one input.
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Ok(Value),
    Err(String),
    None,
}

/// One case of a golden file.
pub struct Case {
    pub f: String,
    pub a: Vec<Value>,
    pub o: Out,
}

/// Puts back the shared values and the long runs a golden file keeps short.
fn expand(value: &Value, refs: &[Value]) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|item| expand(item, refs)).collect()),
        Value::Object(map) => {
            if let Some(index) = map.get("$ref").and_then(Value::as_u64).filter(|_| map.len() == 1) {
                return expand(&refs[index as usize], refs);
            }
            if let Some(Value::Array(runs)) = map.get("$rle").filter(|_| map.len() == 1) {
                let text: String = runs.iter().map(|run| run[0].as_str().unwrap_or_default().repeat(run[1].as_u64().unwrap_or(0) as usize)).collect();
                return Value::String(text);
            }
            Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item, refs))).collect::<Map>())
        }
        other => other.clone(),
    }
}

/// The cases of `tests/golden/<name>.json`.
pub fn load(name: &str) -> Vec<Case> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let file: Value = serde_json::from_str(&text).unwrap_or_else(|error| panic!("{path}: {error}"));
    let refs: Vec<Value> = file["refs"].as_array().cloned().unwrap_or_default();
    file["cases"]
        .as_array()
        .unwrap_or_else(|| panic!("{path}: no cases"))
        .iter()
        .map(|case| {
            let case = expand(case, &refs);
            let o = &case["o"];
            Case {
                f: case["f"].as_str().unwrap_or_default().to_owned(),
                a: case["a"].as_array().cloned().unwrap_or_default(),
                o: if let Some(ok) = o.get("ok") {
                    Out::Ok(ok.clone())
                } else if let Some(err) = o.get("err") {
                    Out::Err(err.as_str().unwrap_or_default().to_owned())
                } else {
                    Out::None
                },
            }
        })
        .collect()
}

/// Whether two values are the same as JSON text: the same fields in the same order, the same numbers.
pub fn same(a: &Value, b: &Value) -> bool {
    js::stringify(a) == js::stringify(b)
}

/// Whether two objects have the same fields, in any order at the top, and the same values below.
pub fn same_fields(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(key, value)| b.get(key).is_some_and(|other| same(value, other))),
        _ => same(a, b),
    }
}

/// Runs every case of a golden file through `call` and fails with what differed.
pub fn replay(name: &str, call: impl Fn(&str, &[Value]) -> Out) {
    replay_with(name, &[], call);
}

/// The same, where the functions named in `loose` give documents whose fields may come in another order
/// (a typed document writes its own fields first).
pub fn replay_with(name: &str, loose: &[&str], call: impl Fn(&str, &[Value]) -> Out) {
    replay_seen(name, loose, |_| {}, call);
}

/// The same, comparing what `seen` leaves of each answer, recorded and given.
pub fn replay_seen(name: &str, loose: &[&str], seen: impl Fn(&mut Value), call: impl Fn(&str, &[Value]) -> Out) {
    let cases = load(name);
    assert!(!cases.is_empty(), "{name}: no cases");
    let mut failures = Vec::new();
    let mut by_function: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
    for case in &cases {
        let mut got = call(&case.f, &case.a);
        let mut want = case.o.clone();
        for out in [&mut got, &mut want] {
            if let Out::Ok(value) = out {
                seen(value);
            }
        }
        let fine = match (&got, &want) {
            (Out::Ok(got), Out::Ok(want)) if loose.contains(&case.f.as_str()) => same_fields(got, want),
            (Out::Ok(got), Out::Ok(want)) => same(got, want),
            (a, b) => a == b,
        };
        if !fine {
            *by_function.entry(case.f.as_str()).or_default() += 1;
            failures.push(format!("{}({})\n  want {}\n  got  {}", case.f, show(&Out::Ok(Value::Array(case.a.clone()))), show(&want), show(&got)));
        }
    }
    if !failures.is_empty() {
        let shown: Vec<_> = failures.iter().take(12).cloned().collect();
        panic!("{name}: {} of {} cases differ {by_function:?}\n{}", failures.len(), cases.len(), shown.join("\n"));
    }
}

fn show(out: &Out) -> String {
    let text = match out {
        Out::Ok(value) => js::stringify(value),
        Out::Err(error) => format!("error {error:?}"),
        Out::None => "undefined".to_owned(),
    };
    if text.len() > 600 { format!("{}… ({} bytes)", text.chars().take(600).collect::<String>(), text.len()) } else { text }
}

/// A function's answer as a case records it.
pub fn ok(value: impl Into<Value>) -> Out {
    Out::Ok(value.into())
}

/// A function that may give nothing.
pub fn maybe(value: Option<impl Into<Value>>) -> Out {
    value.map_or(Out::None, |value| Out::Ok(value.into()))
}

/// A function that may refuse.
pub fn result(value: bk_base::Result<impl Into<Value>>) -> Out {
    match value {
        Ok(value) => Out::Ok(value.into()),
        Err(error) => Out::Err(error.to_string()),
    }
}

/// A chat from its JSON, with its messages.
pub fn chat(value: &Value) -> bk_state::Chat {
    use bk_state::{Chat, Doc, Message, Rows};
    let mut map = value.as_object().cloned().unwrap_or_default();
    let messages = map.remove("messages");
    let mut chat = Chat::from_map(map);
    chat.messages = Rows::from(
        messages
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|message| Message::from_map(message.as_object().cloned().unwrap_or_default()))
            .collect::<Vec<_>>(),
    );
    chat
}

/// A run from its JSON, with its steps.
pub fn run(value: &Value) -> bk_state::Run {
    use bk_state::{Doc, Rows, Run, Step};
    let mut map = value.as_object().cloned().unwrap_or_default();
    let steps = map.remove("steps");
    let mut run = Run::from_map(map);
    run.steps = Rows::from(
        steps
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|step| Step::from_map(step.as_object().cloned().unwrap_or_default()))
            .collect::<Vec<_>>(),
    );
    run
}

/// A bot from its JSON.
pub fn bot(value: &Value) -> bk_state::Bot {
    bk_state::Doc::from_map(value.as_object().cloned().unwrap_or_default())
}

/// The bots of a JSON list.
pub fn bots(value: &Value) -> Vec<bk_state::Bot> {
    value.as_array().into_iter().flatten().map(bot).collect()
}

/// A message from its JSON.
pub fn message(value: &Value) -> bk_state::Message {
    bk_state::Doc::from_map(value.as_object().cloned().unwrap_or_default())
}

/// A document as JSON.
pub fn json(doc: &impl bk_state::Doc) -> Value {
    Value::Object(doc.to_map())
}

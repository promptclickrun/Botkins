//! What the golden tests share: the steps the JavaScript played (`tests/golden/*.json`, made by
//! `node tests/generate.mjs`), replayed here, and the comparison of what it said with what this says.

#![allow(dead_code)]

use std::{collections::HashMap, path::Path};

use bk_base::{Json, Value};
use bk_models::RateTable;

/// How an answer looks: nothing (JavaScript's `undefined`), a value, or a refusal in words.
pub type Answer = Result<Option<Value>, String>;

/// A step of the golden file.
pub struct Step<'a> {
    pub call: &'a str,
    pub args: &'a [Value],
    pub id: Option<&'a str>,
    pub raw: &'a Value,
}

/// Plays the steps of `group` through `run`, and says which step differs and how.
pub fn replay(group: &str, mut run: impl FnMut(&Step) -> Answer) -> usize {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{group}.json"));
    let text = std::fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    let steps: Vec<Value> = serde_json::from_str(&text).expect("a golden file is JSON");
    let mut failures = Vec::new();
    for (at, raw) in steps.iter().enumerate() {
        let step = Step { call: raw.text("call").unwrap_or_default(), args: raw.list("args"), id: raw.text("id"), raw };
        let answer = run(&step);
        let wanted: Answer = match raw.text("throws") {
            Some(words) => Err(words.to_owned()),
            None => Ok(raw.get("out").cloned()),
        };
        let fine = match (&answer, &wanted) {
            (Ok(got), Ok(want)) => match (got, want) {
                (None, None) => true,
                (Some(got), Some(want)) => same(got, want),
                _ => false,
            },
            (Err(got), Err(want)) => got == want,
            _ => false,
        };
        if !fine {
            failures.push(format!(
                "step {at}: {} {}\n   JavaScript: {}\n   Rust:       {}",
                step.call,
                show(&Value::Array(step.args.to_vec())),
                describe(&wanted),
                describe(&answer)
            ));
        }
    }
    assert!(failures.is_empty(), "{} of {} steps differ:\n{}", failures.len(), steps.len(), failures.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    steps.len()
}

fn describe(answer: &Answer) -> String {
    match answer {
        Ok(None) => "(nothing)".into(),
        Ok(Some(value)) => show(value),
        Err(words) => format!("refused: {words}"),
    }
}

fn show(value: &Value) -> String {
    let text = bk_base::js::stringify(value);
    if text.len() > 600 { format!("{}...", bk_base::js::head(&text, 600)) } else { text }
}

/// Equal as the app sees them: numbers by their value, objects with their fields in the same order.
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|((kx, vx), (ky, vy))| kx == ky && same(vx, vy)),
        _ => a == b,
    }
}

/// Whether the argument is JavaScript's `undefined`.
pub fn undefined(value: &Value) -> bool {
    value.get("$undefined").is_some()
}

/// `String(value ?? "")`.
pub fn text(value: &Value) -> String {
    if value.is_null() || undefined(value) { String::new() } else { bk_base::js::string(value) }
}

/// What the steps made and named (`id`): plain values, and rate tables.
#[derive(Default)]
pub struct Ctx {
    consts: HashMap<String, Value>,
    tables: HashMap<String, RateTable>,
}

impl Ctx {
    /// Keeps a value under the step's id.
    pub fn keep(&mut self, id: &str, value: Value) {
        self.consts.insert(id.to_owned(), value);
    }

    /// Keeps a rate table made of a document under the step's id.
    pub fn keep_table(&mut self, id: &str, document: &Value) {
        self.tables.insert(id.to_owned(), RateTable::parse(document));
    }

    /// The argument, with each `{ "$obj": id }` in it made the value it names.
    pub fn value(&self, arg: &Value) -> Value {
        match arg {
            Value::Array(items) => Value::Array(items.iter().map(|item| self.value(item)).collect()),
            Value::Object(fields) => match fields.get("$obj").and_then(Value::as_str) {
                Some(id) => self.consts.get(id).cloned().unwrap_or(Value::Null),
                None if fields.contains_key("$repeat") => {
                    let [text, times] = fields["$repeat"].as_array().map(Vec::as_slice).unwrap_or_default() else { return Value::Null };
                    Value::String(text.as_str().unwrap_or_default().repeat(times.as_u64().unwrap_or(0) as usize))
                }
                None => Value::Object(fields.iter().map(|(key, value)| (key.clone(), self.value(value))).collect()),
            },
            other => other.clone(),
        }
    }

    /// The table an argument names, if it names one.
    pub fn table(&self, arg: &Value) -> Option<&RateTable> {
        self.tables.get(arg.get("$obj")?.as_str()?)
    }
}

/// A workspace made of the document the generator kept: `{ bots, chats, runs, decisionCalls? }`.
pub fn state_of(document: &Value) -> bk_state::State {
    use bk_state::Doc;
    let mut state = bk_state::State::default();
    let maps = |key: &str| -> Vec<bk_base::Map> { document.list(key).iter().filter_map(|item| item.as_object().cloned()).collect() };
    for bot in maps("bots") {
        state.bots_mut().push(bk_state::Bot::from_map(bot));
    }
    for chat in maps("chats") {
        state.push_chat(bk_state::Chat::from_map(chat));
    }
    // `add_run` puts a run in front, as the app does: the document lists them in that order.
    for run in maps("runs").into_iter().rev() {
        state.add_run(bk_state::Run::from_map(run));
    }
    if document.has("decisionCalls") {
        *state.key_mut("decisionCalls") = document.at("decisionCalls").clone();
    }
    state
}

/// A text longer than 80 units, as `len|first 30|last 30`: a long text is checked by its size and its two ends.
pub fn brief(value: &Value) -> Value {
    match value {
        Value::String(text) if bk_base::js::len(text) > 80 => {
            Value::String(format!("{}|{}|{}", bk_base::js::len(text), bk_base::js::head(text, 30), bk_base::js::tail(text, 30)))
        }
        Value::Array(items) => Value::Array(items.iter().map(brief).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, field)| (key.clone(), brief(field))).collect()),
        other => other.clone(),
    }
}

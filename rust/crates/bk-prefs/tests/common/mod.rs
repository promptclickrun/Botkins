//! What the tests of this crate share: reading the golden files and making a workspace to try things on.

#![allow(dead_code)]

use std::{path::PathBuf, sync::Arc};

use bk_base::{Json, Map, Value};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Bot, Doc};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

/// A golden file, read as the generator wrote it: runs of one short unit are written as a marker
/// (`\u{e000}count\u{e001}unit\u{e002}`) and are put back before the text is read as JSON. The big
/// values that cases share are put in where the cases name them.
pub fn golden(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let raw = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let mut text = String::with_capacity(raw.len() * 2);
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c != '\u{e000}' {
            text.push(c);
            continue;
        }
        let count: String = chars.by_ref().take_while(|c| *c != '\u{e001}').collect();
        let unit: String = chars.by_ref().take_while(|c| *c != '\u{e002}').collect();
        text.push_str(&unit.repeat(count.parse().expect("a count")));
    }
    let mut root: Value = serde_json::from_str(&text).expect("JSON");
    let named = root.at("named").clone();
    resolve(&mut root, &named);
    root
}

fn resolve(value: &mut Value, named: &Value) {
    match value {
        Value::Object(map) => {
            if map.len() == 1
                && let Some(name) = map.get("$named").and_then(Value::as_str)
            {
                *value = named.at(name).clone();
                // What is named may name other values.
                resolve(value, named);
                return;
            }
            for held in map.values_mut() {
                resolve(held, named);
            }
        }
        Value::Array(list) => list.iter_mut().for_each(|held| resolve(held, named)),
        _ => {}
    }
}

/// A value with the fields that were `undefined` in the JavaScript taken out.
pub fn without_undefined(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            Value::Object(map.iter().filter(|(_, held)| !is_undefined(held)).map(|(key, held)| (key.clone(), without_undefined(held))).collect())
        }
        Value::Array(list) => Value::Array(list.iter().map(|held| if is_undefined(held) { Value::Null } else { without_undefined(held) }).collect()),
        other => other.clone(),
    }
}

/// Whether an argument is `undefined` in the JavaScript.
pub fn is_undefined(value: &Value) -> bool {
    value.as_object().is_some_and(|map| map.len() == 1 && map.get("$undefined") == Some(&Value::Bool(true)))
}

/// The arguments of a case, with `undefined` as nothing.
pub struct Given<'a>(pub &'a [Value]);

impl<'a> Given<'a> {
    /// The argument, or nothing when it is `undefined` or left out.
    pub fn opt(&self, at: usize) -> Option<&'a Value> {
        self.0.get(at).filter(|held| !is_undefined(held))
    }
    /// The argument as JSON: `null` when it is `undefined`.
    pub fn val(&self, at: usize) -> &'a Value {
        self.opt(at).unwrap_or(&Value::Null)
    }
    pub fn text(&self, at: usize) -> &'a str {
        self.opt(at).and_then(Value::as_str).unwrap_or_default()
    }
}

/// What a recorded case expects: a value, nothing (`undefined`), or an error's message.
pub fn expected(case: &Value) -> Result<Option<Value>, String> {
    match case.text("error") {
        Some(error) => Err(error.to_owned()),
        None => Ok(case.as_object().and_then(|map| map.get("ok")).cloned()),
    }
}

/// Checks every case of a file against what `answer` says. Answers are compared field by field and in order.
pub fn replay(file: &str, answer: impl Fn(&str, &Given, i64) -> Result<Option<Value>, String>) -> usize {
    let raw = golden(file);
    let now = raw.at("now").as_i64().expect("now");
    let cases = raw.at("cases").as_array().expect("cases");
    let mut wrong = Vec::new();
    for case in cases {
        let name = case.text("fn").unwrap_or_default();
        // Operations on a workspace are replayed by a test of their own.
        if name == "operation" {
            continue;
        }
        let args: Vec<Value> = case
            .at("args")
            .as_array()
            .map(|list| list.iter().map(|arg| if is_undefined(arg) { arg.clone() } else { without_undefined(arg) }).collect())
            .unwrap_or_default();
        // Here a harness can't be chosen: a patch that names one changes nothing (feature.rs has the test of that).
        if name == "changeSettings" && args.get(1).is_some_and(|patch| patch.has("harness") || patch.has("harnessEngine")) {
            continue;
        }
        let want = expected(case);
        let got = answer(name, &Given(&args), now);
        // What comes from a whole state has its fields in the order the state keeps them, which differs from the JavaScript's.
        let same = match (&want, &got) {
            _ if matches!(name, "migrateAgents" | "migrateLooks") => want == got,
            (Ok(a), Ok(b)) => {
                a.as_ref().map(|v| serde_json::to_string(v).unwrap_or_default()) == b.as_ref().map(|v| serde_json::to_string(v).unwrap_or_default())
            }
            _ => want == got,
        };
        if !same {
            wrong.push(format!("{name}({}):\n  js:   {want:?}\n  rust: {got:?}", serde_json::to_string(&args).unwrap_or_default()));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {} cases differ:\n{}",
        wrong.len(),
        cases.len(),
        wrong
            .iter()
            .take(12)
            .map(|text| {
                let all: Vec<&str> = text.split("\n").collect();
                format!("{}\n{}\n{}", all[0].chars().take(60).collect::<String>(), all.get(1).map_or("", |l| l), all.get(2).map_or("", |l| l))
                    .chars()
                    .take(900)
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    );
    cases.len()
}

/// A workspace in a temporary folder.
pub struct Fresh {
    pub ws: Arc<Workspace>,
    pub dir: TempDir,
}

impl Fresh {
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

    /// Puts these bots in.
    pub fn with_bots(self, bots: &[Value]) -> Self {
        {
            let mut state = self.ws.write();
            for bot in bots {
                let map: Map = bot.as_object().cloned().unwrap_or_default();
                state.bots_mut().push(Bot::from_map(map));
            }
        }
        self
    }
}

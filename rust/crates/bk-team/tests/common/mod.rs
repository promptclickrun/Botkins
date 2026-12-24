//! What every golden test shares: reading a golden file, and comparing what Rust answers with what the JavaScript did.

#![allow(dead_code)]

use std::{fs, io::Read, path::PathBuf};

use bk_base::{Map, Value};

/// A golden file, with the big values its cases share written back in.
pub struct Golden {
    pub cases: Vec<Case>,
    pub raw: Value,
}

/// One recorded call: the function, its arguments and what the JavaScript answered.
pub struct Case {
    pub name: String,
    pub args: Vec<Value>,
    pub expected: Expected,
}

/// What the JavaScript answered: a value (or nothing at all, for `undefined`), or an error's message.
pub enum Expected {
    Value(Option<Value>),
    Error(String),
}

pub fn path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.gz"))
}

/// A golden file as JSON. The files are stored gzipped.
pub fn read(name: &str) -> Value {
    let mut text = String::new();
    let file = fs::File::open(path(name)).unwrap_or_else(|error| panic!("{name}: {error}"));
    flate2::read::GzDecoder::new(file).read_to_string(&mut text).unwrap_or_else(|error| panic!("{name}: {error}"));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{name}: {error}"))
}

fn unfold(value: &Value, refs: &Map) -> Value {
    match value {
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$w") => {
            let name = fields["$w"].as_str().expect("a name");
            unfold(refs.get(name).unwrap_or_else(|| panic!("no shared value named {name}")), refs)
        }
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$list") => {
            let parts = fields["$list"].as_array().expect("a list");
            let count = parts[1].as_u64().expect("a count");
            Value::Array((0..count).map(|index| numbered(&unfold(&parts[0], refs), index)).collect())
        }
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$rep") => {
            let parts = fields["$rep"].as_array().expect("a list");
            let count = parts[2].as_u64().expect("a count") as usize;
            Value::String(format!("{}{}", parts[0].as_str().unwrap_or_default(), parts[1].as_str().unwrap_or_default().repeat(count)))
        }
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, inner)| (key.clone(), unfold(inner, refs))).collect()),
        Value::Array(items) => Value::Array(items.iter().map(|inner| unfold(inner, refs)).collect()),
        other => other.clone(),
    }
}

/// The template with "$i" written as the item's number.
fn numbered(template: &Value, index: u64) -> Value {
    match template {
        Value::String(text) => Value::String(text.replace("$i", &index.to_string())),
        Value::Array(items) => Value::Array(items.iter().map(|item| numbered(item, index)).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, item)| (key.clone(), numbered(item, index))).collect()),
        other => other.clone(),
    }
}

/// A value of a golden file with the shared values written back in. `raw` is the file's `{ refs, … }`.
pub fn expand(value: &Value, raw: &Value) -> Value {
    unfold(value, raw.get("refs").and_then(Value::as_object).unwrap_or(&Map::new()))
}

/// Reads `{ refs, cases }` or a bare list of cases.
pub fn load(name: &str) -> Golden {
    let raw = read(name);
    let (refs, cases) = match &raw {
        Value::Object(fields) => (fields.get("refs").and_then(Value::as_object).cloned().unwrap_or_default(), fields["cases"].clone()),
        other => (Map::new(), other.clone()),
    };
    let cases = cases
        .as_array()
        .expect("a list of cases")
        .iter()
        .map(|case| {
            let case = case.as_array().expect("a case");
            let expected = match case[2].as_object() {
                Some(answer) if answer.contains_key("e") => Expected::Error(answer["e"].as_str().unwrap_or_default().to_owned()),
                Some(answer) => Expected::Value(answer.get("v").cloned()),
                None => panic!("a case without an answer"),
            };
            Case {
                name: case[0].as_str().expect("a name").to_owned(),
                args: case[1].as_array().expect("arguments").iter().map(|arg| unfold(arg, &refs)).collect(),
                expected,
            }
        })
        .collect();
    Golden { cases, raw }
}

/// The same value, as JSON says: objects in the same order, and numbers equal whether written whole or not.
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|((kx, vx), (ky, vy))| kx == ky && same(vx, vy)),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|(vx, vy)| same(vx, vy)),
        _ => a == b,
    }
}

/// What a function gave back, for `check`: a value, nothing, or an error.
pub type Answer = Result<Option<Value>, String>;

/// Runs each case through `run` and reports every difference at once.
pub fn check(golden: &Golden, run: impl Fn(&str, &[Value]) -> Answer) {
    let mut wrong = Vec::new();
    for (index, case) in golden.cases.iter().enumerate() {
        let got = run(&case.name, &case.args);
        let ok = match (&case.expected, &got) {
            (Expected::Value(None), Ok(None)) => true,
            (Expected::Value(Some(want)), Ok(Some(have))) => same(want, have),
            (Expected::Error(want), Err(have)) => want == have,
            _ => false,
        };
        if !ok {
            let show = |value: &Value| {
                let text = value.to_string();
                if text.len() > 600 { format!("{}…", text.chars().take(600).collect::<String>()) } else { text }
            };
            let want = match &case.expected {
                Expected::Value(Some(value)) => show(value),
                Expected::Value(None) => "undefined".to_owned(),
                Expected::Error(message) => format!("throws {message}"),
            };
            let have = match &got {
                Ok(Some(value)) => show(value),
                Ok(None) => "undefined".to_owned(),
                Err(message) => format!("throws {message}"),
            };
            wrong.push(format!("#{index} {}({})\n  JS:   {want}\n  Rust: {have}", case.name, show(&Value::Array(case.args.clone()))));
        }
    }
    assert!(wrong.is_empty(), "{} of {} cases differ:\n{}", wrong.len(), golden.cases.len(), wrong.iter().take(25).cloned().collect::<Vec<_>>().join("\n"));
}

//! What the tests share: golden vectors and a workspace in a temporary folder.
#![allow(dead_code)]

use std::{path::Path, sync::Arc};

use bk_base::{Json, Value};
use bk_core::{Headless, Opening, Workspace};
use tokio_util::sync::CancellationToken;

/// A golden file, parsed.
pub fn golden(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).expect("golden JSON")
}

/// JSON with every whole number written as an integer, so 5 and 5.0 are the same.
pub fn norm(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9.0e15 => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(norm).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), norm(item))).collect()),
        other => other.clone(),
    }
}

/// What a golden case expects: its answer, or the sentence it was refused with.
pub fn expect(case: &Value) -> Result<Value, String> {
    match case.text("err") {
        Some(error) => Err(error.to_owned()),
        None => Ok(case.at("ok").clone()),
    }
}

/// Checks one answer against a case.
#[track_caller]
pub fn same(case: &Value, got: Result<Value, bk_base::Error>) {
    let got = got.map(|value| norm(&value)).map_err(|error| error.message().to_owned());
    let want = expect(case).map(|value| norm(&value));
    assert_eq!(got, want, "for {}", serde_json::to_string(case).unwrap_or_default());
}

/// A value the workspace hides wherever it is printed, as the host hides the logins the person saved.
pub const HIDDEN: &str = "made-up-Login-7431";

pub fn workspace(dir: &Path) -> Arc<Workspace> {
    let opening = Opening {
        dir: dir.into(),
        version: "1.2.3".into(),
        host: Arc::new(Headless::default()),
        scrub: Some(std::sync::Arc::new(|text: &str| text.contains(HIDDEN).then(|| text.replace(HIDDEN, "•••")))),
        closing: CancellationToken::new(),
    };
    Workspace::open(opening).expect("a workspace")
}

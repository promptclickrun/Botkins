//! What the golden tests share.
#![allow(dead_code)]

use std::path::PathBuf;

use bk_base::{Json, Value, js};
use bk_plugins::reading::{FileEntry, Files};

/// A golden file, parsed.
pub fn golden(name: &str) -> Value {
    use std::io::Read;
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json.gz"));
    let file = std::fs::File::open(&path).unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    let mut text = String::new();
    flate2::read::GzDecoder::new(file).read_to_string(&mut text).unwrap_or_else(|error| panic!("cannot unpack {}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{} is not JSON: {error}", path.display()))
}

/// A file as the generator keeps it: text, or `{ pad }` / `{ list }` for a long one.
pub fn expand(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_owned();
    }
    if let Some(pad) = value.get("pad") {
        let list = pad.as_array().expect("a pad is a list");
        return format!("{}{}{}", list[0].as_str().unwrap(), list[1].as_str().unwrap().repeat(list[2].as_u64().unwrap() as usize), list[3].as_str().unwrap());
    }
    let list = value.get("list").and_then(Value::as_array).expect("a list");
    let items: Vec<String> = (0..list[2].as_u64().unwrap()).map(|index| list[1].as_str().unwrap().replace("{i}", &index.to_string())).collect();
    format!("{}{}{}", list[0].as_str().unwrap(), items.join(","), list[3].as_str().unwrap())
}

/// The files of a case, in memory.
pub fn files_of(value: &Value) -> Files {
    let mut files = Files::new();
    for (name, content) in value.as_object().expect("files are an object") {
        files.insert(name.clone(), FileEntry { bytes: expand(content).into_bytes(), mode: 0o644 });
    }
    files
}

/// Compares two documents, field order included, and says where they differ.
pub fn same(what: &str, actual: &Value, expected: &Value) {
    let (actual, expected) = (js::stringify(actual), js::stringify(expected));
    if actual != expected {
        let at = actual.bytes().zip(expected.bytes()).position(|(a, b)| a != b).unwrap_or(actual.len().min(expected.len()));
        let from = at.saturating_sub(60);
        let show = |text: &str| text.get(from..(at + 140).min(text.len())).unwrap_or(&text[from.min(text.len())..]).to_owned();
        panic!("{what}\n  differs at byte {at}\n  rust: …{}\n  node: …{}", show(&actual), show(&expected));
    }
}

/// Every case of a list of the golden.
pub fn cases<'a>(golden: &'a Value, key: &str) -> &'a [Value] {
    golden.list(key)
}

fn repeated(rest: &str) -> Option<String> {
    let (rest, after) = rest.split_once('|').unwrap_or((rest, ""));
    let (unit, times) = rest.rsplit_once(':')?;
    Some(format!("{}{after}", unit.repeat(times.parse::<usize>().ok()?)))
}

fn numbered(value: &Value, i: u64) -> Value {
    match value {
        Value::String(text) => Value::from(text.replace("{i}", &i.to_string())),
        Value::Array(list) => Value::Array(list.iter().map(|item| numbered(item, i)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), numbered(item, i))).collect()),
        _ => value.clone(),
    }
}

/// "@@repeat:<unit>:<times>" (then "|<text>" if more follows) stands for the unit written that many times, anywhere in a case.
pub fn expand_deep(value: &Value) -> Value {
    match value {
        Value::String(text) => match text.strip_prefix("@@repeat:").and_then(repeated) {
            Some(written) => Value::from(written),
            None => value.clone(),
        },
        Value::Array(list) => Value::Array(list.iter().map(expand_deep).collect()),
        Value::Object(map) => match map.get("@@each") {
            Some(each) => (0..each["count"].as_u64().unwrap_or(0)).map(|i| expand_deep(&numbered(&each["item"], i))).collect(),
            None => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand_deep(item))).collect()),
        },
        _ => value.clone(),
    }
}

/// An answer too long to keep in a golden is kept as its length and the SHA-256 of its JSON.
pub fn shrink(value: Value) -> Value {
    let text = js::stringify(&value);
    if js::len(&text) > 4000 { bk_base::json!({ "len": js::len(&text), "sha": bk_plugins::util::sha256_hex(text.as_bytes()) }) } else { value }
}

/// What a function that may refuse, or answer nothing, comes to: `{ ok }`, `{ error }` or `{}`.
pub fn outcome(result: bk_base::Result<Option<Value>>) -> Value {
    match result {
        Ok(Some(value)) => bk_base::json!({ "ok": shrink(value) }),
        Ok(None) => bk_base::json!({}),
        Err(error) => bk_base::json!({ "error": error.message() }),
    }
}

/// A long line is kept as its length and the SHA-256 of its text.
pub fn line_kept(line: &str) -> String {
    if js::len(line) > 300 { format!("@@{}:{}", js::len(line), bk_plugins::util::sha256_hex(line.as_bytes())) } else { line.to_owned() }
}

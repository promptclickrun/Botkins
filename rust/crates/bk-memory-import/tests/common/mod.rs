//! What the golden tests share: the cases the JavaScript answered, and how a Rust answer is compared with them.
#![allow(dead_code)]

use std::sync::Arc;

use bk_base::{Json, Value};
use bk_core::Workspace;
use bk_memory_import::{export::Segment, limits::ZipLimits};
use bk_upkeep::{links::Links, runner::Upkeep};

/// The upkeep of a test's workspace, where the runs of the import's questions are recorded.
pub fn upkeep(ws: &Arc<Workspace>) -> Arc<Upkeep> {
    let options = bk_upkeep::runner::Options { timer: false, battery: Some(Arc::new(|| false)), ..Default::default() };
    Upkeep::new(ws, Links::default(), options)
}

/// One case the JavaScript answered.
pub struct Case {
    pub f: String,
    pub a: Vec<Value>,
    pub r: Option<Value>,
    pub err: Option<String>,
    /// Only whether it failed is compared: the words of the two inflaters differ.
    pub loose: bool,
    /// The time zone the JavaScript ran in, for a case that depends on it.
    pub zone: Option<String>,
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
            loose: case.truthy("loose"),
            zone: case.text("zone").map(str::to_owned),
        })
        .collect()
}

fn show(result: &Result<Value, String>) -> String {
    match result {
        Ok(value) => serde_json::to_string(value).unwrap_or_default().chars().take(500).collect(),
        Err(error) => format!("error: {error}"),
    }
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
        if case.zone.as_deref().is_some_and(|zone| zone != bk_base::time::local_zone()) {
            continue;
        }
        count += 1;
        let want = match (&case.err, &case.r) {
            (Some(err), _) => Err(err.clone()),
            (None, Some(r)) => Ok(r.clone()),
            (None, None) => Ok(Value::Null),
        };
        let same = if case.loose { got.is_err() == want.is_err() } else { got == want };
        if !same {
            let given = serde_json::to_string(&case.a).unwrap_or_default().chars().take(200).collect::<String>();
            bad.push(format!("{} {given}\n   want {}\n   got  {}", case.f, show(&want), show(&got)));
        }
    }
    assert!(bad.is_empty(), "{} of {count} cases differ:\n{}", bad.len(), bad.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    count
}

/// A number as JSON holds it: whole when it is whole.
pub fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 { Value::from(value as i64) } else { Value::from(value) }
}

/// A segment as the JavaScript has it.
pub fn segment_value(segment: &Segment) -> Value {
    let mut map = bk_base::Map::new();
    map.insert("file".into(), segment.file.as_str().into());
    map.insert("line".into(), segment.line.into());
    if let Some(heading) = &segment.heading {
        map.insert("heading".into(), heading.as_str().into());
    }
    map.insert("text".into(), segment.text.as_str().into());
    Value::Object(map)
}

pub fn segment_from(value: &Value) -> Segment {
    Segment {
        file: value.text("file").unwrap_or_default().to_owned(),
        line: value.at("line").as_u64().unwrap_or(1),
        heading: value.text("heading").map(str::to_owned),
        text: value.text("text").unwrap_or_default().to_owned(),
    }
}

pub fn segments_from(value: &Value) -> Vec<Segment> {
    value.as_array().into_iter().flatten().map(segment_from).collect()
}

/// The limits an archive is read with, as a case or a scene gives them: what is not given keeps the default.
pub fn zip_limits(spec: &Value) -> ZipLimits {
    let mut limits = ZipLimits::default();
    let set = |key: &str| spec.at(key).as_f64();
    if let Some(value) = set("maxZipBytes") {
        limits.max_zip_bytes = value as u64;
    }
    if let Some(value) = set("maxEntries") {
        limits.max_entries = value as u64;
    }
    if let Some(value) = set("maxEntryBytes") {
        limits.max_entry_bytes = value as u64;
    }
    if let Some(value) = set("maxTotalBytes") {
        limits.max_total_bytes = value as u64;
    }
    if let Some(value) = set("bombRatioMinBytes") {
        limits.bomb_ratio_min_bytes = value as u64;
    }
    if let Some(value) = set("maxInflateRatio") {
        limits.max_inflate_ratio = value;
    }
    if let Some(value) = set("maxNormalizedChars") {
        limits.max_normalized_chars = value as usize;
    }
    if let Some(value) = set("maxBufferedSegments") {
        limits.max_buffered_segments = value as usize;
    }
    limits
}

/// An archive the scenes use, by its name (`chatgpt`, `claude`, `tie`, `empty`, `slip`, `bomb`).
pub fn fixture(name: &str) -> Vec<u8> {
    use base64::Engine as _;
    let path = format!("{}/tests/golden/scenes.json", env!("CARGO_MANIFEST_DIR"));
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("a golden file")).expect("JSON");
    base64::engine::general_purpose::STANDARD.decode(golden.at("fixtures").text(name).expect("a fixture")).expect("base 64")
}

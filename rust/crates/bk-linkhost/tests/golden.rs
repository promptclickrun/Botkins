//! Replays the golden vectors of tests/golden (written by tests/generate.mjs from the real JavaScript `LinkHost`) on this crate: the same
//! calls in the same order, as the owner, an admin and members. What each call answered, and the `link.json` left in the end, must be the
//! same, field order included, once what the random and the clock make different is put away (`plain`, the twin of the generator's).

mod common;

use std::collections::HashMap;
use std::path::Path;

use bk_base::{Json, JsonMut, Map, Value};
use regex::Regex;

use common::World;

fn read(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

/// What the random and the clock make different, as `plain` of tests/generate.mjs does it.
fn plain(value: &Value, known: &[String]) -> Value {
    fn codes(value: &Value, found: &mut Vec<String>) {
        match value {
            Value::Array(items) => items.iter().for_each(|item| codes(item, found)),
            Value::Object(map) => {
                for (key, inner) in map {
                    match inner.as_str() {
                        Some(code) if key == "code" && code.chars().count() >= 8 => found.push(code.to_owned()),
                        _ => codes(inner, found),
                    }
                }
            }
            _ => {}
        }
    }
    struct Walk<'a> {
        codes: Vec<String>,
        known: &'a [String],
        seen: HashMap<String, String>,
        id: Regex,
        key: Regex,
    }
    impl Walk<'_> {
        fn name(&mut self, text: &str) -> String {
            let next = self.seen.len() + 1;
            self.seen.entry(text.to_owned()).or_insert_with(|| format!("<id:{next}>")).clone()
        }

        fn text(&mut self, item: &str) -> String {
            let mut out = item.to_owned();
            for code in &self.codes {
                out = out.replace(code.as_str(), "<code>");
            }
            for word in self.known {
                if out.contains(word.as_str()) {
                    let name = self.name(word);
                    out = out.replace(word.as_str(), &name);
                }
            }
            let out = self.key.replace_all(&out, "${1}<random>").into_owned();
            let id = self.id.clone();
            let mut result = String::new();
            let mut last = 0;
            for found in id.find_iter(&out) {
                result.push_str(&out[last..found.start()]);
                result.push_str(&self.name(found.as_str()));
                last = found.end();
            }
            result.push_str(&out[last..]);
            result
        }

        fn walk(&mut self, item: &Value, key: &str) -> Value {
            match item {
                Value::String(text) => {
                    if ["serverId", "publicKey", "privateKey", "lookup", "salt", "presenceKey"].contains(&key) {
                        Value::from("<random>")
                    } else {
                        Value::from(self.text(text))
                    }
                }
                Value::Number(number) => {
                    if number.as_f64().is_some_and(|n| n >= 1e12) {
                        Value::from("<time>")
                    } else {
                        item.clone()
                    }
                }
                Value::Array(items) => Value::Array(items.iter().map(|inner| self.walk(inner, key)).collect()),
                Value::Object(map) => {
                    let mut out = Map::new();
                    for (inner, field) in map {
                        let name = self.text(inner);
                        out.insert(name, self.walk(field, inner));
                    }
                    Value::Object(out)
                }
                other => other.clone(),
            }
        }
    }
    let mut found = Vec::new();
    codes(value, &mut found);
    let id = Regex::new(r"\b[a-z]_[A-Za-z0-9]{8,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b").expect("a pattern");
    let key = Regex::new(r"([#&?]k=)[A-Za-z0-9_-]{20,}").expect("a pattern");
    Walk { codes: found, known, seen: HashMap::new(), id, key }.walk(value, "")
}

/// Where two values first differ, as a path.
fn difference(left: &Value, right: &Value, path: &str) -> Option<String> {
    match (left, right) {
        (Value::Object(a), Value::Object(b)) => {
            for (index, ((ka, va), (kb, vb))) in a.iter().zip(b.iter()).enumerate() {
                if ka != kb {
                    return Some(format!("{path}: field {index} is `{ka}` here and `{kb}` in the JavaScript"));
                }
                if let Some(found) = difference(va, vb, &format!("{path}.{ka}")) {
                    return Some(found);
                }
            }
            (a.len() != b.len()).then(|| format!("{path}: {} fields here, {} in the JavaScript", a.len(), b.len()))
        }
        (Value::Array(a), Value::Array(b)) => {
            for (index, (va, vb)) in a.iter().zip(b.iter()).enumerate() {
                if let Some(found) = difference(va, vb, &format!("{path}[{index}]")) {
                    return Some(found);
                }
            }
            (a.len() != b.len()).then(|| format!("{path}: {} items here, {} in the JavaScript", a.len(), b.len()))
        }
        _ => (left != right).then(|| format!("{path}: {left} here, {right} in the JavaScript")),
    }
}

/// What the steps refer to: the ids of devices, and what earlier calls saved under a name.
#[derive(Default)]
struct Names {
    devices: HashMap<String, String>,
    saved: HashMap<String, Value>,
}

fn fill(item: &Value, names: &Names) -> Value {
    match item {
        Value::Array(items) => Value::Array(items.iter().map(|inner| fill(inner, names)).collect()),
        Value::Object(map) => match map.get("$").and_then(Value::as_str) {
            Some(path) => match path.strip_prefix("dev.") {
                Some(name) => names.devices.get(name).map_or(Value::Null, |id| Value::from(id.as_str())),
                None => {
                    let mut parts = path.split('.');
                    let mut found = parts.next().and_then(|head| names.saved.get(head)).cloned().unwrap_or(Value::Null);
                    for part in parts {
                        found = found.at(part).clone();
                    }
                    found
                }
            },
            None => Value::Object(map.iter().map(|(key, inner)| (key.clone(), fill(inner, names))).collect()),
        },
        other => other.clone(),
    }
}

#[tokio::test]
async fn the_calls_answer_as_the_javascript_host_does() {
    let script = read("script.json");
    let golden = read("answers.json");
    let world = World::new(true);
    let mut names = Names::default();
    let mut members: HashMap<String, String> = HashMap::new();
    let mut known: Vec<String> = Vec::new();
    let mut answers = Vec::new();
    for step in script.as_array().expect("steps") {
        let op = step.text("op").unwrap_or_default();
        match op {
            "name" => {
                world.link.set_name(step.at("value")).expect("a name");
                answers.push(Value::Null);
            }
            "member" => {
                let id = step.text("id").unwrap_or_default();
                let group = fill(step.at("group"), &names);
                world.add_member(id, step.text("name").unwrap_or_default(), group.as_str().unwrap_or_default());
                members.insert(step.text("as").unwrap_or_default().to_owned(), id.to_owned());
                answers.push(Value::Null);
            }
            "device" => {
                let member = step.text("member").and_then(|name| members.get(name)).cloned();
                let id = world.add_device_on(
                    step.text("name").unwrap_or_default(),
                    step.text("platform").unwrap_or_default(),
                    step.at("key").as_u64().unwrap_or(0) as u8,
                    member.as_deref(),
                    step.text("person").unwrap_or_default(),
                );
                if step.yes("admin") {
                    world.link.store.set_admin(&id, true).expect("an admin");
                }
                known.push(id.clone());
                names.devices.insert(step.text("as").unwrap_or_default().to_owned(), id);
                answers.push(bk_base::json!({"ok": "<device>"}));
            }
            "call" => {
                let method = step.text("m").unwrap_or_default();
                let args: Vec<Value> = step.list("a").iter().map(|arg| fill(arg, &names)).collect();
                let who = step.text("who").unwrap_or("owner");
                let outcome = if who == "owner" { world.local(method, args).await } else { world.from(&names.devices[who], method, args).await };
                for _ in 0..8 {
                    tokio::task::yield_now().await;
                }
                if let (Ok(value), Some(name)) = (&outcome, step.text("save")) {
                    names.saved.insert(name.to_owned(), value.clone());
                }
                answers.push(match outcome {
                    Ok(value) => bk_base::json!({"ok": value}),
                    Err(error) => bk_base::json!({"err": error.shown()}),
                });
            }
            other => panic!("unknown step {other}"),
        }
    }
    let ours = plain(&Value::Array(answers), &known);
    if let Some(found) = difference(&ours, golden.at("answers"), "answers") {
        let index = found.split(['[', ']']).nth(1).and_then(|n| n.parse::<usize>().ok()).unwrap_or(0);
        let step = &script.as_array().expect("steps")[index];
        if let Some(dir) = std::env::var_os("GOLDEN_DUMP") {
            let dir = std::path::PathBuf::from(dir);
            let _ = std::fs::write(dir.join("ours.json"), serde_json::to_string_pretty(&ours.at("").clone()).unwrap_or_default());
            let _ = std::fs::write(dir.join("ours-step.json"), serde_json::to_string_pretty(&ours[index]).unwrap_or_default());
            let _ = std::fs::write(dir.join("theirs-step.json"), serde_json::to_string_pretty(&golden.at("answers")[index]).unwrap_or_default());
        }
        panic!("step {index} ({} {}) differs from the JavaScript host: {found}", step.text("who").unwrap_or(""), step.text("m").unwrap_or(""));
    }
    // What is left on disk.
    let mut saved: Value = serde_json::from_str(&std::fs::read_to_string(world.link_dir().join("link.json")).expect("link.json")).expect("JSON");
    saved.drop_field("privateKey");
    if let Some(list) = saved.get_mut("devices").and_then(Value::as_array_mut) {
        for device in list {
            device.drop_field("publicKey");
        }
    }
    let ours = plain(&saved, &known);
    if let Some(found) = difference(&ours, golden.at("store"), "link.json") {
        panic!("the saved file differs from the JavaScript host's: {found}");
    }
}

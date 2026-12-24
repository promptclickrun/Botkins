//! A Rust node host, driven through the steps `tests/generate-host.mjs` drove a real JavaScript one
//! through, must give the same answers: the same fields in the same order, and the same sentence for
//! every refusal.

mod common;

use std::collections::HashMap;

use bk_base::{Json, Value, json, now_ms};
use common::{Rig, job, peer};
use regex::Regex;

fn golden() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/host.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("golden")).expect("golden JSON")
}

/// Ids by order of appearance, and times as a word, as the generator makes them.
struct Normal {
    root: String,
    seen: HashMap<String, usize>,
    id: Regex,
    fixed: Regex,
    hash: Regex,
}

impl Normal {
    fn new(root: &str) -> Self {
        Self {
            root: root.to_owned(),
            seen: HashMap::new(),
            id: Regex::new("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("regex"),
            fixed: Regex::new(r"^00000000-0000-4000-8000-\d{12}$").expect("regex"),
            hash: Regex::new(r"\b[0-9a-f]{16}\b").expect("regex"),
        }
    }

    fn fix(&mut self, value: &Value) -> Value {
        match value {
            Value::String(text) => {
                let text = self.hash.replace_all(&text.replace(&self.root, "$ROOT"), "<hash16>").into_owned();
                let mut out = String::new();
                let mut last = 0;
                for found in self.id.find_iter(&text) {
                    out.push_str(&text[last..found.start()]);
                    if self.fixed.is_match(found.as_str()) {
                        out.push_str(found.as_str());
                    } else {
                        let next = self.seen.len() + 1;
                        let number = *self.seen.entry(found.as_str().to_owned()).or_insert(next);
                        out.push_str(&format!("<id{number}>"));
                    }
                    last = found.end();
                }
                out.push_str(&text[last..]);
                Value::String(out)
            }
            Value::Number(number) => match number.as_f64() {
                Some(float) if float > 1.5e12 && float < 4e12 => json!("<time>"),
                Some(float) if float.fract() == 0.0 && float.abs() < 9.0e15 => Value::from(float as i64),
                _ => value.clone(),
            },
            Value::Array(items) => Value::Array(items.iter().map(|item| self.fix(item)).collect()),
            Value::Object(map) => {
                let mut out = serde_json::Map::new();
                for (key, item) in map {
                    if matches!(key.as_str(), "durationMs" | "mtimeMs" | "pid")
                        || (key == "mode" && map.contains_key("mtimeMs"))
                        || (key == "output" && map.get("status").and_then(Value::as_str) == Some("working"))
                    {
                        continue;
                    }
                    out.insert(key.clone(), self.fix(item));
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }
}

/// Puts `$now`, `$ask:n` and `$ROOT` into a payload. `now` is one for all the steps: a request sent twice is the same
/// request only with the same time on it.
fn resolve(value: &Value, root: &str, asks: &HashMap<u32, String>, now: i64) -> Value {
    let mut text = serde_json::to_string(value)
        .expect("json")
        // The folder goes into JSON text, where a backslash is written twice.
        .replace("$ROOT", serde_json::to_string(root).expect("json").trim_matches('"'))
        .replace("\"$now\"", &now.to_string())
        .replace("\"$now-8d\"", &(now - 8 * 24 * 3600 * 1000).to_string())
        .replace("\"$now+1h\"", &(now + 3600 * 1000).to_string());
    let ask = Regex::new(r#""\$ask:(\d+)""#).expect("regex");
    let found: Vec<(String, u32)> = ask.captures_iter(&text).map(|capture| (capture[0].to_owned(), capture[1].parse().expect("number"))).collect();
    for (whole, n) in found {
        text = text.replace(&whole, &serde_json::to_string(asks.get(&n).map_or("no-ask", String::as_str)).expect("json"));
    }
    serde_json::from_str(&text).expect("json")
}

#[cfg_attr(windows, ignore = "recorded on a Mac: /bin/sh, / in paths and links")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_host_answers_every_step_as_the_javascript_host_did() {
    let rig = Rig::new();
    let steps = golden();
    let mut normal = Normal::new(&rig.root);
    let mut asks: HashMap<u32, String> = HashMap::new();
    let (host, now, mut count) = (rig.host.clone(), now_ms(), 0);
    for case in steps.as_array().expect("steps") {
        let step = case.at("step");
        let given = resolve(step, &rig.root, &asks, now);
        let kind = step.text("call").unwrap_or_default();
        let outcome: bk_base::Result<Value> = match kind {
            "view" => Ok(host.view_now()),
            "capabilities" => Ok(host.capabilities()),
            "receive" => host.receive(peer(), given.text("op").unwrap_or_default(), given.at("payload").clone()).await,
            "settle" => {
                let id = given.text("id").unwrap_or_default().to_owned();
                let mut last = Ok(json!({"status": "timeout"}));
                for round in 0..200 {
                    let result = host.receive(peer(), "job.status", json!({"id": id})).await;
                    let done = match &result {
                        Ok(result) => {
                            let status = result.text("status").unwrap_or_default();
                            !matches!(status, "pending" | "working") || (status == "pending" && (result.has("ask") || round > 100 && !result.has("ask")))
                        }
                        Err(_) => true,
                    };
                    last = result;
                    if done {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                last
            }
            "setup" => host.setup(given.at("name")),
            "rename" => host.rename(given.at("name")),
            "share" => host.share_project(given.text("id").unwrap_or_default(), given.at("shared") == &Value::Bool(true)),
            "whole" => Ok(host.set_whole_computer(given.at("on") == &Value::Bool(true))),
            "mode" => host.set_exec_mode(given.text("mode").unwrap_or_default()),
            "allow" => host.add_allowlist_rule(given.at("rule")),
            "removeRule" => {
                let id = given.text("id").map(str::to_owned).or_else(|| {
                    host.with(|data| data.allowlist.get(given.at("index").as_u64().unwrap_or(0) as usize).and_then(|rule| rule.text("id").map(str::to_owned)))
                });
                host.remove_allowlist_rule(id.as_deref())
            }
            "revoke" => host.revoke_grant(given.text("id")),
            "revokeAll" => host.revoke_grant(None),
            "pause" => Ok(host.set_paused(given.at("on") == &Value::Bool(true))),
            "audit" => Ok(host.audit_log(given.at("limit"))),
            "disconnect" => Ok(host.disconnect(None)),
            other => panic!("step {other}"),
        };
        if let (Ok(result), Some(id)) = (&outcome, given.at("payload").text("id").or(given.text("id")))
            && let (Some(ask), Some(n)) = (result.at("ask").text("id"), id.rsplit('-').next().and_then(|tail| tail.parse::<u32>().ok()))
        {
            asks.insert(n, ask.to_owned());
        }
        let got = match outcome {
            Ok(value) => json!({"ok": normal.fix(&value)}),
            Err(error) => json!({"error": normal.fix(&json!(error.message()))}),
        };
        let mut want = serde_json::Map::new();
        for key in ["ok", "error"] {
            if case.has(key) {
                want.insert(key.into(), case.at(key).clone());
            }
        }
        let want = Value::Object(want);
        assert_eq!(serde_json::to_string(&got).expect("json"), serde_json::to_string(&want).expect("json"), "step {count}: {step}");
        count += 1;
    }
    assert!(count > 150);
    let _ = job(0);
}

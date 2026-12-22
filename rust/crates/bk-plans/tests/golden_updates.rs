//! Replays the golden vectors of the tool-update helpers (`providers/cli-updates.mjs`).
mod common;

use std::{collections::HashMap, sync::Mutex};

use bk_base::Json;
use bk_plans::updates::{
    Ask, Channel, Copy, Fetch, Fetched, Files, Install, Pending, build_update_plan, detect_binary_copy, fetch_latest_version, npm_package_from_command,
    plain_update_error,
};
use common::{golden, recorded, same};
use serde_json::{Value, json};

#[test]
fn npm_commands() {
    for case in golden("updates-npm-command") {
        let input = recorded(&case["i"]);
        let got = input.as_str().map_or_else(String::new, npm_package_from_command);
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn plain_errors() {
    for case in golden("updates-plain") {
        let i = &case["i"];
        let got = plain_update_error("Codex", i["target"].as_str().unwrap_or(""), i["error"].as_str().unwrap_or(""));
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

/// The source names the copies use.
fn source(name: &str) -> &'static str {
    ["bundled", "unknown", "npm", "homebrew", "native"].into_iter().find(|known| *known == name).unwrap_or("unknown")
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

#[test]
fn plans() {
    for case in golden("updates-plan") {
        let c = &case["i"]["copy"];
        let copy = Copy {
            binary_path: text(&c["binaryPath"]),
            real_path: None,
            binary_source: source(c["binarySource"].as_str().unwrap_or("")),
            npm_prefix: text(&c["npmPrefix"]),
            npm_package: text(&c["npmPackage"]),
            homebrew_formula: text(&c["homebrewFormula"]),
            package_version: String::new(),
        };
        let meta = recorded(&case["i"]["meta"]);
        let install = meta.at("install").is_object().then(|| {
            let install = meta.at("install");
            Install {
                command: text(&install["command"]),
                url: None,
                npm_package: text(&install["npmPackage"]),
                self_update_args: install["selfUpdateArgs"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect(),
                channel: Channel::from_json(&install["channel"]),
            }
        });
        same(&case, &json!({"ok": build_update_plan(&copy, install.as_ref()).to_json()}), &case["o"]);
    }
}

/// A made-up computer.
struct Computer(Value);

impl Files for Computer {
    fn real_path(&self, file: &str) -> Option<String> {
        if let Some(target) = self.0["links"][file].as_str() {
            return Some(target.to_owned());
        }
        if self.0["fail"].as_array().is_some_and(|files| files.iter().any(|each| each.as_str() == Some(file))) {
            return None;
        }
        Some(file.to_owned())
    }
    fn exists(&self, file: &str) -> bool {
        self.0["files"].get(file).is_some()
    }
    fn read(&self, file: &str) -> Option<String> {
        self.0["files"][file].as_str().map(str::to_owned)
    }
}

#[test]
fn copies() {
    for case in golden("updates-copy") {
        let i = &case["i"];
        let binary = i["binary"].as_str();
        let got = detect_binary_copy(binary, i["bundled"].as_bool().unwrap_or(false), i["pkg"].as_str().unwrap_or(""), &Computer(i.clone()));
        same(&case, &json!({"ok": got.to_json()}), &case["o"]);
    }
}

/// A made-up web: a route answers its URL, anything else fails.
struct Web {
    routes: Value,
    seen: Mutex<Vec<Value>>,
}

impl Fetch for Web {
    fn get<'a>(&'a self, ask: Ask<'a>) -> Pending<'a> {
        self.seen.lock().expect("the log").push(json!({"url": ask.url, "manual": ask.manual, "accept": ask.accept, "agent": ask.user_agent}));
        let route = self.routes.get(ask.url).filter(|route| route["fail"] != json!(true)).cloned();
        Box::pin(async move {
            let route = route?;
            Some(Fetched { ok: route["ok"] != json!(false), location: text(&route["location"]), body: route["body"].as_str().unwrap_or("").to_owned() })
        })
    }
}

#[tokio::test]
async fn fetched() {
    let _ = HashMap::<(), ()>::new();
    for case in golden("updates-fetch") {
        let web = Web { routes: case["i"]["routes"].clone(), seen: Mutex::new(Vec::new()) };
        let got = match Channel::from_json(&case["i"]["channel"]) {
            Some(channel) => fetch_latest_version(&channel, &web).await,
            None => None,
        };
        let seen = Value::Array(web.seen.lock().expect("the log").clone());
        same(&case, &json!({"ok": got, "urls": seen}), &json!({"ok": case["o"]["ok"], "urls": case["urls"]}));
    }
}

#[test]
fn keys() {
    for case in golden("updates-keys") {
        let got = Channel::from_json(&case["i"]).map_or_else(String::new, |channel| channel.key());
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

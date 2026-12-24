//! The credential vault against what the JavaScript did with the same steps (`tests/scenario-vault.mjs`),
//! with the same fake keychains: one wraps a key by reversing its text.

mod common;

use std::{collections::HashSet, path::Path, sync::Arc};

use bk_base::{Json, Result, Value, json};
use bk_credentials::{keystore::KeyStore, secret::Secret, vault::Vault};
use common::{Ids, cases, golden};
use regex::Regex;

fn reverse(text: &str) -> String {
    text.chars().rev().collect()
}

/// `name` as `tests/scenario-vault.mjs` makes it.
struct Fake {
    name: &'static str,
}

impl KeyStore for Fake {
    fn wrap(&self, text: &str) -> Result<String> {
        if self.name == "failing" {
            return Err(bk_base::Error::new("keychain is locked"));
        }
        Ok(format!("wrapped:{}", reverse(text)))
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        if self.name == "dead" || self.name == "failing" {
            return None;
        }
        wrapped.strip_prefix("wrapped:").or_else(|| wrapped.strip_prefix("old:")).map(|rest| Secret::new(reverse(rest)))
    }

    fn earlier(&self, wrapped: &str) -> bool {
        self.name == "earlier" && wrapped.starts_with("old:")
    }
}

fn keychain(name: &str) -> Option<Arc<dyn KeyStore>> {
    let name = match name {
        "none" => return None,
        "dead" => "dead",
        "failing" => "failing",
        "earlier" => "earlier",
        _ => "reverse",
    };
    Some(Arc::new(Fake { name }))
}

fn edit(file: &Path, change: impl FnOnce(&mut Value)) {
    let mut saved: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("reads")).expect("JSON");
    change(&mut saved);
    std::fs::write(file, serde_json::to_string(&saved).expect("serializes")).expect("writes");
}

fn step(vault: &mut Vault, step: &Value, root: &Path) -> Result<Value> {
    let file = root.join("vault.json");
    let text = |key: &str| step.text(key).unwrap_or_default().to_owned();
    Ok(match step.text("op").unwrap_or_default() {
        "put" => {
            // JavaScript refuses a secret that isn't text; the Rust call takes only text.
            let Some(secret) = step.at("secret").as_str() else { return Err(bk_base::Error::new("Invalid secret")) };
            let id = step.at("id").as_str();
            vault.put(secret, step.at("meta"), id)?.into()
        }
        "get" => step.at("ref").as_str().and_then(|reference| vault.get(reference)).map_or(Value::Null, |secret| secret.expose().into()),
        "has" => step.at("ref").as_str().is_some_and(|reference| vault.has(reference)).into(),
        "remove" => match step.at("ref").as_str() {
            Some(reference) => vault.remove(reference)?.into(),
            None => false.into(),
        },
        "prune" => {
            let keep: HashSet<String> = step.at("keep").as_array().into_iter().flatten().filter_map(|item| item.as_str().map(str::to_owned)).collect();
            vault.prune(&text("owner"), &keep)?.into()
        }
        "list" => Value::Array(
            vault
                .list()
                .into_iter()
                .map(|entry| {
                    let created = entry.at("createdAt").as_i64().unwrap_or_default();
                    let updated = entry.at("updatedAt").as_i64().unwrap_or_default();
                    json!({
                        "id": entry.at("id"), "label": entry.at("label"), "kind": entry.at("kind"), "owner": entry.at("owner"),
                        "createdAt": if entry.at("createdAt").is_number() { "number" } else { "undefined" },
                        "updatedAt": if entry.at("updatedAt").is_number() { "number" } else { "undefined" },
                        "newer": updated >= created,
                    })
                })
                .collect(),
        ),
        "reset" => vault.reset().into(),
        "state" => json!({ "locked": vault.locked(), "reason": vault.reason().map(|reason| reason.as_str()), "protection": vault.protection() }),
        "file" => {
            std::fs::write(&file, text("text")).expect("writes");
            Value::Null
        }
        "fileText" => {
            let text = std::fs::read_to_string(&file).expect("reads");
            let text = Regex::new(r#""(iv|tag|data)":"[^"]*""#).expect("a pattern").replace_all(&text, r#""$1":"…""#).into_owned();
            let text = Regex::new(r#""createdAt":\d+"#).expect("a pattern").replace_all(&text, r#""createdAt":0"#).into_owned();
            Regex::new(r#""updatedAt":\d+"#).expect("a pattern").replace_all(&text, r#""updatedAt":0"#).into_owned().into()
        }
        "fileHas" => std::fs::read_to_string(&file).expect("reads").contains(&text("text")).into(),
        "key" => {
            // The key is random: only how its wrapping begins and how long it is.
            let saved: Value = serde_json::from_str(&std::fs::read_to_string(&file).expect("reads")).expect("JSON");
            Value::Object(
                saved
                    .at("key")
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(name, part)| {
                        (
                            name.clone(),
                            part.as_str().map_or_else(
                                || part.clone(),
                                |text| {
                                    format!(
                                        "{}/{}",
                                        text.split_once(':').map_or(text, |(head, _)| head).to_owned() + if text.contains(':') { ":…" } else { "" },
                                        text.chars().count()
                                    )
                                    .into()
                                },
                            ),
                        )
                    })
                    .collect(),
            )
        }
        "keyFile" => root.join("vault.key").exists().into(),
        "mode" => {
            #[cfg(unix)]
            let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&file).expect("exists").permissions()) & 0o777;
            // Windows has no modes: the file is in a folder of the person's own.
            #[cfg(not(unix))]
            let mode = {
                assert!(file.exists(), "exists");
                0o600
            };
            format!("{mode:o}").into()
        }
        "retag" => {
            edit(&file, |saved| {
                let data = saved.at("key").text("data").unwrap_or_default().replacen("wrapped:", "old:", 1);
                saved["key"]["data"] = data.into();
                if let Some(key) = saved["key"].as_object_mut() {
                    key.shift_remove("botkins");
                }
            });
            Value::Null
        }
        "swap" => {
            edit(&file, |saved| {
                let (a, b) = (text("a"), text("b"));
                let first = saved["entries"][&a].take();
                let second = std::mem::replace(&mut saved["entries"][&b], first);
                saved["entries"][&a] = second;
            });
            Value::Null
        }
        "flip" => {
            edit(&file, |saved| {
                use base64::Engine;
                let engine = base64::engine::general_purpose::STANDARD;
                let id = text("id");
                let mut data = engine.decode(saved["entries"][&id].text("data").unwrap_or_default()).expect("base64");
                data[0] ^= 1;
                saved["entries"][&id]["data"] = engine.encode(data).into();
            });
            Value::Null
        }
        "unreadable" => {
            let unreadable = Regex::new(r"^vault\.unreadable-\d+\.json$").expect("a pattern");
            std::fs::read_dir(root).expect("reads").filter_map(|entry| entry.ok()).any(|entry| unreadable.is_match(&entry.file_name().to_string_lossy())).into()
        }
        other => panic!("unknown step {other}"),
    })
}

fn uuid(text: &str) -> Option<usize> {
    let hex = |part: &str| part.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    let parts: Vec<&str> = text.get(..36)?.split('-').collect();
    (parts.len() == 5 && [8, 4, 4, 4, 12].iter().zip(&parts).all(|(n, part)| part.len() == *n && hex(part))).then_some(36)
}

#[test]
fn vault_scenarios_match_the_javascript() {
    let file = golden("vault_scenarios");
    for scenario in cases(&file, "vault") {
        let name = scenario.text("name").unwrap_or_default();
        let root = tempfile::tempdir().expect("a temporary folder");
        let first = scenario.text("keychain").unwrap_or("none");
        let mut vault = Vault::new(root.path(), keychain(first)).expect("opens");
        let mut ids = Ids::new(uuid);
        let results = scenario.at("results").as_array().expect("results");
        assert_eq!(results.len(), scenario.at("steps").as_array().map_or(0, Vec::len));
        for (index, (raw, want)) in scenario.at("steps").as_array().expect("steps").iter().zip(results).enumerate() {
            let this = ids.real(raw);
            if this.text("op") == Some("reopen") {
                vault = Vault::new(root.path(), keychain(this.text("keychain").unwrap_or(first))).expect("opens");
                continue;
            }
            let got = match step(&mut vault, &this, root.path()) {
                Ok(value) => json!({ "value": ids.out(&value) }),
                Err(error) => json!({ "error": ids.out(&Value::from(error.message())) }),
            };
            let want = if want.at("error").is_null() { json!({ "value": want.at("value").clone() }) } else { json!({ "error": want.at("error").clone() }) };
            assert_eq!(got, want, "scenario {name:?}, step {index}: {raw}");
        }
    }
}

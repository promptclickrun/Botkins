//! The recipe library, held to what `a2ui-recipes.mjs` and `recipe-preferences.mjs` do to a real
//! folder (`tests/golden/library.json.gz`): every answer, and every file left behind.

mod common;

use std::{collections::BTreeMap, fs, path::Path};

use bk_base::{Json, Value, js, time::with_now};
use bk_recipes::{
    library::{Ask, Library, SaveOptions, Viewer, compute_recipe_digest, load_builtin_recipes, matches_pre_uax_pin, resolve_recipe_id},
    prefs::Preferences,
};
use common::{apply, base, golden, hash};
use serde_json::json;

const NOW: i64 = 1_700_000_000_000;

fn recipe_of(spec: &Value) -> Value {
    if spec.get("b").is_some() { apply(base(spec.text("b").unwrap()), spec["o"].as_array().unwrap()) } else { spec.clone() }
}

/// A recipe record with its bulky parts replaced by their hashes.
fn slim(value: Value) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.into_iter().map(slim).collect()),
        Value::Object(mut fields) if fields.contains_key("envelope") => {
            for key in ["envelope", "dataSchema", "sampleData"] {
                let held = fields.get(key).cloned().unwrap_or(Value::Null);
                fields.insert(key.into(), Value::String(hash(&js::stringify(&held))));
            }
            Value::Object(fields)
        }
        other => other,
    }
}

fn listing(dir: &Path) -> BTreeMap<String, String> {
    fn walk(at: &Path, rel: &str, out: &mut BTreeMap<String, String>) {
        let Ok(read) = fs::read_dir(at) else { return };
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if entry.file_type().unwrap().is_dir() {
                walk(&entry.path(), &path, out);
            } else {
                out.insert(path, hash(&String::from_utf8_lossy(&fs::read(entry.path()).unwrap())));
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, "", &mut out);
    out
}

fn viewer(spec: &Value) -> Viewer<'_> {
    match spec.get("bot").and_then(Value::as_str) {
        Some(bot) => Viewer::Bot(bot),
        None => Viewer::Host,
    }
}

fn step(library: &Library, memo: &mut Option<String>, spec: &Value) -> Result<Value, String> {
    let sub = |value: Option<&Value>| -> Option<Value> {
        match value {
            Some(Value::String(text)) if text == "@last" => memo.clone().map(Value::String),
            other => other.cloned(),
        }
    };
    let ask = Ask {
        viewer: viewer(spec),
        include_usage: spec.get("usage").is_some_and(|u| u == true),
        version: spec.get("version").and_then(Value::as_str),
        query: spec.get("query").and_then(Value::as_str),
    };
    let done = |result: bk_base::Result<Value>| result.map_err(|error| error.to_string());
    let id = || spec.text("id").unwrap_or_default();
    match spec.text("op").unwrap() {
        "list" => done(library.list_recipes(&ask).map(Value::Array)),
        "get" => done(library.get_recipe(&spec["id"], &ask).map(|found| found.map_or(Value::Null, slim))),
        "save" => {
            let recipe = recipe_of(&spec["recipe"]);
            let envelope = if spec.get("text").is_some_and(|t| t == true) { Value::String(js::stringify(&recipe)) } else { recipe };
            let options = SaveOptions {
                envelope,
                if_match: sub(spec.get("ifMatch")),
                visibility: spec.get("visibility").cloned(),
                is_routine: spec.get("routine").is_some_and(|r| r == true),
                shared_target: spec.get("target").is_some_and(|t| t == "shared"),
                viewer: viewer(spec),
            };
            let saved = library.save_local_recipe(&options);
            if let Ok(saved) = &saved {
                *memo = Some(saved.sha256.clone());
            }
            done(saved.map(|saved| saved.to_value()))
        }
        "uninstall" => done(library.uninstall_local_recipe(id()).map(Value::Bool)),
        "matching" => done(library.matching_local_cards(spec.text("bot").unwrap(), spec.text("prompt").unwrap()).map(|ids| json!(ids))),
        "access" => done(library.recipe_access(id(), &ask).map(|access| match access {
            None => Value::Null,
            Some(access) => access.usage.map_or_else(|| json!({}), |usage| json!({ "usage": usage })),
        })),
        "writePrefs" => done(library.write_recipe_preferences(id(), &spec["prefs"]).map(|()| Value::Null)),
        "readPrefs" => done(library.read_recipe_preferences(id()).map(|prefs| prefs.to_value())),
        "readSettings" => done(library.read_recipe_settings(id()).map(|prefs| prefs.to_value())),
        "raw" => {
            let file = library.dir().join(spec.text("file").unwrap());
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            let text = spec.text("text").map_or_else(|| js::stringify(&recipe_of(&spec["recipe"])), str::to_owned);
            fs::write(file, text).unwrap();
            Ok(Value::Null)
        }
        "saveReviewed" => {
            let envelope = recipe_of(&spec["recipe"]);
            let digest = compute_recipe_digest(&envelope);
            let prefs = &spec["prefs"];
            let preferences = Preferences {
                usage: prefs.text("usage").map(str::to_owned),
                bot_ids: prefs.list("botIds").iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                binding: prefs.get("binding").cloned(),
            };
            let if_match = sub(spec.get("ifMatch"));
            done(library.save_reviewed_recipe(&envelope, &digest, if_match.as_ref().and_then(Value::as_str), &preferences))
        }
        "pinned" => {
            let sha = sub(spec.get("sha"));
            let surface = json!({ "ownerBotId": spec.get("bot"), "recipe": { "recipeId": id(), "version": spec.get("version"), "sha256": sha } });
            done(library.pinned_studio_recipe(&surface).map(|recipe| Value::String(hash(&js::stringify(&recipe)))))
        }
        "resolve" => Ok(Value::String(resolve_recipe_id(&spec["raw"]))),
        other => panic!("{other}"),
    }
}

#[test]
fn the_library_does_to_a_folder_what_javascript_does() {
    for scenario in golden("library") {
        let name = scenario.text("name").unwrap();
        if name == "builtins" {
            let want: Vec<Vec<String>> = scenario["ids"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row.as_array().unwrap().iter().map(|cell| cell.as_str().unwrap().to_owned()).collect())
                .collect();
            let got: Vec<Vec<String>> =
                load_builtin_recipes().unwrap().iter().map(|item| vec![item.id.clone(), item.version.clone(), item.sha256.clone()]).collect();
            assert_eq!(got, want);
            continue;
        }
        if name == "pin" {
            for case in scenario["cases"].as_array().unwrap() {
                assert_eq!(matches_pre_uax_pin(&case[0], &case[1]), case[2] == true, "{case}");
            }
            continue;
        }
        let folder = tempfile::tempdir().unwrap();
        let library = Library::new(folder.path());
        let mut memo = None;
        with_now(NOW, || {
            for spec in scenario["steps"].as_array().unwrap() {
                let got = step(&library, &mut memo, spec);
                let label = format!("{name}: {spec}");
                match (got, spec.get("err")) {
                    (Ok(value), None) => assert_eq!(js::stringify(&value), js::stringify(spec.get("ok").unwrap_or(&Value::Null)), "{label}"),
                    (Err(message), Some(want)) => {
                        let want = want.as_str().unwrap();
                        // A damaged file says what the parser said, which differs between engines.
                        if want.starts_with("Corrupted local a2ui-recipes index.json: ") {
                            assert!(message.starts_with("Corrupted local a2ui-recipes index.json: "), "{label}: {message}");
                        } else if spec.text("op") == Some("readSettings") && !want.starts_with("Review this") {
                            assert!(!message.is_empty(), "{label}");
                        } else {
                            assert_eq!(message, want, "{label}");
                        }
                    }
                    (got, want) => panic!("{label}: got {got:?}, wanted {want:?}"),
                }
            }
        });
        let want: BTreeMap<String, String> = scenario["files"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect();
        assert_eq!(listing(folder.path()), want, "{name}: the files left behind");
    }
}

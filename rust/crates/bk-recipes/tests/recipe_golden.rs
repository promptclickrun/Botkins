//! The recipe validator, Studio and expander, held to what the JavaScript modules answer
//! (`tests/golden/recipe-*.json.gz`, from `tests/generate.mjs`).

mod common;

use bk_base::{Json, Value, js};
use bk_recipes::recipe::{
    ExpandOptions, Problem, ValidateOptions, expand_recipe_to_a2ui_messages, format_recipe_errors, recipe_studio_transition, resolve_recipe_studio,
    validate_recipe,
};
use common::{apply, base, golden, hash};
use serde_json::json;

fn problems(list: &Value) -> Vec<Problem> {
    list.as_array().unwrap().iter().map(|pair| Problem::new(pair[0].as_str().unwrap(), pair[1].as_str().unwrap())).collect()
}

#[test]
fn validation_says_what_javascript_says() {
    let vectors = golden("recipe-validate");
    let mut checked = 0;
    for vector in &vectors {
        if vector.text("kind") == Some("format") {
            for case in vector["cases"].as_array().unwrap() {
                assert_eq!(format_recipe_errors(&problems(&case[0])), case[1].as_str().unwrap());
            }
            continue;
        }
        let input = if let Some(big) = vector.get("big").and_then(Value::as_u64) {
            Value::String(format!("{{\"a\":\"{}\"}}", "a".repeat(big as usize)))
        } else if let Some(raw) = vector.get("raw") {
            raw.clone()
        } else {
            let recipe = apply(base(vector.text("b").unwrap()), vector["o"].as_array().unwrap());
            if vector.get("text").is_some_and(|t| t == true) { Value::String(js::stringify(&recipe)) } else { recipe }
        };
        let options = ValidateOptions {
            allowed_publishers: vector.get("allowed").map(|list| list.as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_owned()).collect()),
            stored: vector.get("stored").is_some_and(|s| s == true),
        };
        let got = validate_recipe(&input, &options);
        let label = format!("{vector}");
        let want: Vec<Problem> = problems(&vector["e"]);
        assert_eq!(got.errors, want, "{label}");
        match vector["h"].as_str() {
            Some(want_hash) => assert_eq!(hash(&js::stringify(got.recipe.as_ref().expect("a recipe")))[..], *want_hash, "{label}"),
            None => assert!(got.recipe.is_none(), "{label}"),
        }
        checked += 1;
    }
    assert!(checked > 200, "{checked}");
}

#[test]
fn studio_and_expansion_say_what_javascript_says() {
    for vector in golden("recipe-studio") {
        let label = format!("{vector}");
        match vector.text("kind") {
            Some("resolve") => {
                let recipe = if vector.get("busy").is_some() { busy() } else { base("draft") };
                let state = if vector.get("undef").is_some_and(|u| u == true) { None } else { Some(&vector["state"]) };
                match resolve_recipe_studio(&recipe, &vector["data"], state, &ValidateOptions::default()) {
                    Ok(list) => assert_eq!(Value::Array(list), vector["ok"], "{label}"),
                    Err(error) => assert_eq!(error.to_string(), vector.text("err").unwrap(), "{label}"),
                }
            }
            Some("transition") => {
                let recipe = if vector.get("bare").is_some() { json!({}) } else { base("draft") };
                let got = recipe_studio_transition(&recipe, vector.text("source").unwrap(), vector.text("event").unwrap());
                assert_eq!(got.as_deref(), vector["to"].as_str(), "{label}");
            }
            Some("expand") => {
                let opts = &vector["opts"];
                let options = ExpandOptions {
                    surface_id: opts.text("surfaceId").unwrap_or_default().to_owned(),
                    catalog_version: opts.get("catalogVersion").and_then(Value::as_i64),
                    send_data_model: opts.get("sendDataModel").is_some_and(|v| v == true),
                    state_id: opts.get("stateId").cloned(),
                    stored: opts.get("stored").is_some_and(|v| v == true),
                };
                match expand_recipe_to_a2ui_messages(&base(vector.text("recipe").unwrap()), &vector["data"], &options) {
                    Ok(done) => {
                        let want = &vector["ok"];
                        assert_eq!(done.surface_id, want.text("surfaceId").unwrap(), "{label}");
                        assert_eq!(done.recipe_id, want.text("recipeId").unwrap(), "{label}");
                        assert_eq!(done.version, want.text("version").unwrap(), "{label}");
                        assert_eq!(done.messages.len() as u64, want["n"].as_u64().unwrap(), "{label}");
                        assert_eq!(done.messages[0], want["first"], "{label}");
                        assert_eq!(hash(&js::stringify(&Value::Array(done.messages.clone()))), want.text("h").unwrap(), "{label}");
                        if let Some(components) = want.get("components") {
                            assert_eq!(done.messages[1]["updateComponents"]["components"], *components, "{label}");
                        }
                    }
                    Err(error) => assert_eq!(error.to_string(), vector.text("err").unwrap(), "{label}"),
                }
            }
            other => panic!("{other:?}"),
        }
    }
}

fn busy() -> Value {
    let mut recipe = base("draft");
    let extra = json!([
        { "id": "tabs", "component": "Tabs", "tabs": [{ "title": "Hidden", "child": "info" }, { "title": "Visible", "child": "status" }] },
        { "id": "rows", "component": "List", "children": { "componentId": "info", "path": "/items" } },
        { "id": "modal", "component": "Modal", "trigger": "status", "content": "info" },
        { "id": "deck", "component": "CardDeck", "activeIndex": 1, "steps": [{ "id": "a", "label": "A", "child": "info" }, { "id": "b", "label": "B", "child": "status" }] }
    ]);
    let fields = recipe.as_object_mut().unwrap();
    let components = fields.get_mut("components").unwrap().as_array_mut().unwrap();
    components[0]["children"].as_array_mut().unwrap().extend(["tabs", "rows", "modal", "deck"].map(Value::from));
    components.extend(extra.as_array().unwrap().iter().cloned());
    let conditions = fields.get_mut("studio").unwrap()["conditions"].as_array_mut().unwrap();
    conditions.push(json!({ "component": "info", "path": "/a~1b", "op": "equals", "value": 0 }));
    conditions.push(json!({ "component": "info", "path": "/flag", "op": "present" }));
    recipe
}

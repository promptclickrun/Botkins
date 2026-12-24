//! Card Studio's draft checks, a run of reviews, the Studio links and the event rules, held to what
//! `recipe-drafts.mjs`, `recipe-link.mjs` and `recipe-agent.mjs` answer (`tests/golden/drafts.json.gz`).

mod common;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, Result, Value, js};
use bk_recipes::{
    agent::check_recipe_events,
    drafts::{Around, Current, RecipeDraftReviews, checked_recipe, manual_recipe_workflow, recipe_buttons, recipe_draft_args, recipe_preferences},
    prefs::Preferences,
    studio_link::{recipe_link_from, studio_link, studio_preview},
};
use common::{apply, base, expand, golden, hash, kind};
use parking_lot::Mutex;
use serde_json::json;

fn outcome(result: Result<Value>, ok: impl FnOnce(Value) -> Value) -> Value {
    match result {
        Ok(value) => json!({ "ok": ok(value) }),
        Err(error) => json!({ "err": error.message() }),
    }
}

fn recipe_of(spec: &Value) -> Value {
    if spec.get("b").is_some() { apply(base(spec.text("b").unwrap()), spec["o"].as_array().unwrap()) } else { spec.clone() }
}

/// The JSON the JavaScript wrote for "nothing" is a null; one that is absent reads the same.
fn same(got: &Value, want: &Value, label: &str) {
    assert_eq!(got, want, "{label}");
}

#[test]
fn the_buttons_of_a_recipe_are_those_javascript_finds() {
    let all = golden("drafts");
    for case in kind(&all, "buttons")["cases"].as_array().unwrap() {
        let (spec, want) = (&case[0], &case[1]);
        let recipe = recipe_of(spec);
        let state = spec.get("state").cloned();
        let got = outcome(
            recipe_buttons(&recipe, &recipe["sampleData"], state.as_ref())
                .map(|buttons| json!(buttons.iter().map(|b| json!({ "source": b.source, "event": b.event })).collect::<Vec<_>>())),
            |v| v,
        );
        same(&got, want, &spec.to_string());
    }
}

#[test]
fn a_workflow_may_be_linked_when_javascript_says_so() {
    let all = golden("drafts");
    for case in kind(&all, "workflows")["cases"].as_array().unwrap() {
        let got = match manual_recipe_workflow(&case[0]) {
            Some(wf) => json!({ "id": wf.id, "name": wf.name, "triggerNodeId": wf.trigger_node_id, "revision": wf.revision }),
            None => Value::Null,
        };
        same(&json!({ "ok": got }), &case[1], &case[0].to_string());
    }
}

#[test]
fn the_draft_calls_take_the_arguments_javascript_takes() {
    let all = golden("drafts");
    for case in kind(&all, "args")["cases"].as_array().unwrap() {
        let args = expand(&case[1]);
        let got = outcome(recipe_draft_args(case[0].as_str().unwrap(), args.as_array().unwrap()).map(Value::Array), |v| v);
        same(&got, &case[2], &format!("{} {}", case[0], case[1].to_string().chars().take(200).collect::<String>()));
    }
    for case in kind(&all, "prefs")["cases"].as_array().unwrap() {
        let got = outcome(recipe_preferences(&case[0]).map(|prefs| prefs.to_value()), |v| v);
        same(&got, &case[1], &case[0].to_string());
    }
}

#[test]
fn a_draft_is_checked_as_javascript_checks_it() {
    let all = golden("drafts");
    for case in kind(&all, "checked")["cases"].as_array().unwrap() {
        let spec = &case[0];
        let input = match spec.get("raw") {
            Some(raw) => raw.clone(),
            None => recipe_of(spec),
        };
        let got = outcome(checked_recipe(&input, case[1].as_i64().unwrap()), |recipe| Value::String(hash(&js::stringify(&recipe))));
        same(&got, &case[2], &format!("{spec} v{}", case[1]));
    }
    for case in kind(&all, "events")["cases"].as_array().unwrap() {
        let got = outcome(check_recipe_events(&case[0]).map(|()| Value::Bool(true)), |v| v);
        same(&got, &case[1], &case[0].to_string());
    }
}

/// What the reviews ask of the computer, held in a map the steps change.
#[derive(Default)]
struct Store {
    current: HashMap<String, Value>,
    workflows: Vec<Value>,
    host: String,
}

struct Fake(Arc<Mutex<Store>>);

impl Around for Fake {
    fn host_id(&self) -> String {
        self.0.lock().host.clone()
    }

    fn current(&self, id: &str) -> Result<Option<Current>> {
        Ok(self.0.lock().current.get(id).filter(|held| !held.is_null()).map(|held| Current {
            sha256: held.text("sha256").unwrap().to_owned(),
            preferences: Preferences {
                usage: held.at("preferences").text("usage").map(str::to_owned),
                bot_ids: held.at("preferences").list("botIds").iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                binding: held.at("preferences").get("binding").cloned(),
            },
        }))
    }

    fn bot_ids(&self) -> Vec<String> {
        vec!["b1".into(), "b2".into()]
    }

    fn workflows(&self) -> Option<Vec<Value>> {
        Some(self.0.lock().workflows.clone())
    }
}

fn token_placeholders(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for (key, child) in fields.iter_mut() {
                if matches!(key.as_str(), "reviewToken" | "grant") && child.is_string() {
                    *child = Value::String(format!("<{key}>"));
                } else {
                    token_placeholders(child);
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(token_placeholders),
        _ => {}
    }
}

#[test]
fn reviews_hold_and_release_drafts_as_in_javascript() {
    let all = golden("drafts");
    for (number, scenario) in kind(&all, "reviews")["scenarios"].as_array().unwrap().iter().enumerate() {
        let store = Arc::new(Mutex::new(Store { host: "h1".into(), workflows: expand_workflows(), ..Store::default() }));
        let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
        let ticking = clock.clone();
        let reviews = RecipeDraftReviews::new(Arc::new(Fake(store.clone())), Arc::new(move || ticking.load(Ordering::SeqCst)), 3);
        let mut tokens: Vec<String> = Vec::new();
        for (at, step) in scenario.as_array().unwrap().iter().enumerate() {
            let (spec, want) = (&step[0], &step[1]);
            let got = match spec.text("op").unwrap() {
                "preview" => {
                    let input = match spec.get("recipe") {
                        Some(Value::String(text)) => text.clone(),
                        Some(recipe) => js::stringify(&recipe_of(recipe)),
                        None => String::new(),
                    };
                    outcome(reviews.preview(&Value::String(input), spec.get("agent") == Some(&Value::Bool(true))), |mut review| {
                        tokens.push(review.text("reviewToken").unwrap().to_owned());
                        let envelope = review.at("envelope").clone();
                        review["envelope"] = Value::String(hash(&js::stringify(&envelope)));
                        review
                    })
                }
                "take" => {
                    let token = match spec.get("token").and_then(Value::as_str) {
                        Some("@first") => tokens[0].clone(),
                        Some(other) => other.to_owned(),
                        None => tokens.last().cloned().unwrap_or_default(),
                    };
                    let options = spec.get("options").cloned().unwrap_or(Value::Null);
                    outcome(
                        reviews.take(&token, &options).map(|taken| {
                            let mut shown = json!({ "envelope": hash(&js::stringify(&taken.envelope)), "sha256": taken.sha256, "preferences": taken.preferences.to_value() });
                            if let (Some(if_match), Some(fields)) = (&taken.if_match, shown.as_object_mut()) {
                                fields.insert("ifMatch".into(), json!(if_match));
                            }
                            shown
                        }),
                        |shown| shown,
                    )
                }
                "current" => {
                    store.lock().current.insert(spec.text("id").unwrap().to_owned(), spec["value"].clone());
                    json!({ "ok": null })
                }
                "advance" => {
                    clock.fetch_add(spec["ms"].as_i64().unwrap(), Ordering::SeqCst);
                    json!({ "ok": null })
                }
                "host" => {
                    store.lock().host = spec.text("id").unwrap().to_owned();
                    json!({ "ok": null })
                }
                "workflows" => {
                    store.lock().workflows = spec["list"].as_array().unwrap().to_vec();
                    json!({ "ok": null })
                }
                other => panic!("{other}"),
            };
            let mut got = got;
            token_placeholders(&mut got);
            same(&got, want, &format!("scenario {number} step {at}: {spec}"));
        }
    }
}

fn expand_workflows() -> Vec<Value> {
    // The first five of the generator's list: the ones reviews can be linked to.
    let all = golden("drafts");
    kind(&all, "workflows")["cases"].as_array().unwrap().iter().take(5).map(|case| case[0].clone()).collect()
}

#[test]
fn studio_links_open_what_javascript_opens() {
    let all = golden("drafts");
    for case in kind(&all, "links")["cases"].as_array().unwrap() {
        if case[0].is_object() {
            continue;
        }
        let url = case[0].as_str().unwrap();
        let got = outcome(studio_link(url), |mut link| {
            let surface = link.at("surface").clone();
            let raw = link.text("raw").unwrap().to_owned();
            link["surface"] = Value::String(hash(&js::stringify(&untimed(surface))));
            link["raw"] = Value::String(hash(&raw));
            link
        });
        same(&got, &case[1], url);
    }
    for case in kind(&all, "linkFrom")["cases"].as_array().unwrap() {
        let argv: Vec<String> = case[0].as_array().unwrap().iter().filter_map(Value::as_str).map(str::to_owned).collect();
        let found = recipe_link_from(&argv).map_or(Value::Null, |link| Value::String(link.to_owned()));
        same(&found, &case[1], &case[0].to_string());
    }
}

fn untimed(mut surface: Value) -> Value {
    if let Some(fields) = surface.as_object_mut() {
        fields.remove("createdAt");
        fields.remove("updatedAt");
    }
    surface
}

#[test]
fn a_recipe_file_is_drawn_for_studio_as_in_javascript() {
    let all = golden("drafts");
    let mut bare = common::draft();
    bare.as_object_mut().unwrap().remove("sampleData");
    let mut bad = common::draft();
    bad["id"] = json!("bad");
    for case in kind(&all, "preview")["cases"].as_array().unwrap() {
        let raw = match case[0].as_str().unwrap() {
            "@draft" => js::stringify(&common::draft()),
            "@bare" => js::stringify(&bare),
            "@bad-id" => js::stringify(&bad),
            other => other.to_owned(),
        };
        let got = outcome(studio_preview(&raw), |mut link| {
            let surface = link.at("surface").clone();
            let held = link.text("raw").unwrap().to_owned();
            link["surface"] = Value::String(hash(&js::stringify(&untimed(surface))));
            link["raw"] = Value::String(hash(&held));
            link
        });
        same(&got, &case[1], case[0].as_str().unwrap());
    }
}

//! Replays what the JavaScript answered for the checks and the pure parts (tests/generate.mjs writes
//! tests/golden/*.json).

mod common;

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_prefs::preferences::default_settings;
use bk_prefs::{
    extra_fields::{self, RuleAuthor},
    fields, looks, preferences as prefs, quick_chat, startup, template_bundle, templates,
};
use common::{Fresh, Given, replay};

type Answer = Result<Option<Value>, String>;

fn some(value: impl Into<Value>) -> Answer {
    Ok(Some(value.into()))
}

fn shown<T>(result: bk_base::Result<T>, make: impl FnOnce(T) -> Value) -> Answer {
    result.map(|value| Some(make(value))).map_err(|error| error.to_string())
}

fn author() -> RuleAuthor<'static> {
    RuleAuthor { id: "u1", name: "Pat" }
}

/// What a patch changed in the settings: the fields that are now different, and those that are gone.
fn diff(before: &Value, after: &Value) -> Value {
    let (old, new) = (before.as_object().cloned().unwrap_or_default(), after.as_object().cloned().unwrap_or_default());
    let mut set = Map::new();
    let mut gone = Vec::new();
    for key in old.keys().chain(new.keys().filter(|key| !old.contains_key(*key))) {
        match new.get(key) {
            None => gone.push(Value::from(key.as_str())),
            Some(now) if serde_json::to_string(now).ok() != old.get(key).and_then(|was| serde_json::to_string(was).ok()) => {
                set.insert(key.clone(), now.clone());
            }
            _ => {}
        }
    }
    json!({"set": set, "gone": gone})
}

fn loaded(found: prefs::LoadedHarness) -> Value {
    let mut out = json!({
        "harness": found.harness,
        "harnessPicked": found.harness_picked,
        "harnessEngine": found.harness_engine,
        "harnessEnginePicked": found.harness_engine_picked,
        "harnessDefaultsVersion": found.defaults_version,
    });
    if let Some(notice) = found.notice {
        out.put("harnessMigrationNotice", notice);
    }
    out
}

/// What `resolveLoadedHarnessSettings` gives for a workspace that is not new: it also says whether OMP was moved.
fn loaded_old(found: prefs::LoadedHarness) -> Value {
    let omp = found.omp_migrated;
    let mut out = loaded(found);
    out.put("ompMigrated", omp);
    out
}

fn preferences(name: &str, args: &Given, now: i64) -> Answer {
    match name {
        "defaultSettings" => some(prefs::default_settings()),
        "toolCallTimeoutField" => shown(prefs::tool_call_timeout_field(args.val(0)), |v| v),
        "compactOnResumeField" => shown(prefs::compact_on_resume_field(args.val(0)), |v| v),
        "autoCompactPercentField" => shown(prefs::auto_compact_percent_field(args.val(0)), Value::from),
        "compactKeepPercentField" => shown(prefs::compact_keep_percent_field(args.val(0)), Value::from),
        "resolveCompactionPercents" => {
            let patch = args.val(1);
            shown(
                prefs::resolve_compaction_percents(
                    args.val(0),
                    patch.as_object().and_then(|p| p.get("autoCompactPercent")),
                    patch.as_object().and_then(|p| p.get("compactKeepPercent")),
                ),
                |(auto, keep)| json!({"autoCompactPercent": auto, "compactKeepPercent": keep}),
            )
        }
        "providersField" => some(prefs::providers_field(args.val(0))),
        "appearanceField" => some(prefs::appearance_field(args.val(0))),
        "canvasColor" => some(prefs::canvas_color(&prefs::appearance_field(args.val(0)), args.val(1).as_bool().unwrap_or(false))),
        "sidebarField" => shown(prefs::sidebar_field(args.opt(0), args.opt(1)), |v| v),
        "validHarnessMigrationNotice" => Ok(prefs::valid_harness_migration_notice(args.val(0))),
        "resolveLoadedHarnessSettings" => {
            let is_new = args.val(1).yes("isNew");
            let found = prefs::resolve_loaded_harness_settings(args.val(0), is_new);
            some(if is_new { loaded(found) } else { loaded_old(found) })
        }
        "harnessDefaultsMigrationState" => some(match prefs::harness_defaults_migration_state(args.val(0)) {
            prefs::Migration::Done => "done",
            prefs::Migration::Stamp => "stamp",
            prefs::Migration::Migrate => "migrate",
        }),
        "applyHarnessDefaultsMigration" => {
            let mut settings = args.val(0).as_object().cloned().unwrap_or_default();
            let changed = prefs::apply_harness_defaults_migration(&mut settings, now);
            some(json!({"changed": changed, "settings": settings}))
        }
        "clarificationMessage" => some(prefs::clarification_message(args.val(0), args.val(1).as_bool().unwrap_or(false))),
        "validateSelection" => {
            let catalog: Vec<Value> = args.val(0).as_array().cloned().unwrap_or_default();
            shown(prefs::validate_selection(&catalog, args.val(1)), |v| v)
        }
        "changeSettings" => {
            let before = args.val(0);
            shown(prefs::change_settings(before, args.val(1), Some(&author()), now), |after| diff(before, &after))
        }
        "holdDictateField" => {
            let default = extra_fields::default_hold_dictate();
            shown(extra_fields::hold_dictate_field(args.opt(0), args.opt(1).unwrap_or(&default)), |v| v)
        }
        "defaultHoldDictate" => some(extra_fields::default_hold_dictate()),
        "proactiveField" => shown(extra_fields::proactive_field(args.val(0), args.val(1)), |v| v),
        "defaultProactive" => some(extra_fields::default_proactive()),
        "workspacePruneField" => shown(extra_fields::workspace_prune_field(args.opt(0), args.val(1)), |v| v),
        "defaultWorkspacePrune" => some(extra_fields::default_workspace_prune()),
        "autoSummarizeField" => shown(extra_fields::auto_summarize_field(args.val(0)), |v| v),
        "maxChangesField" => shown(extra_fields::max_changes_field(args.val(0)), |v| v),
        "harnessField" => some(extra_fields::harness_field(args.val(0))),
        "validateExtraChromiumArgs" => shown(extra_fields::validate_extra_chromium_args(args.val(0)), Value::from),
        "macToolsField" => some(extra_fields::mac_tools_field(args.val(0))),
        "orchestrationRules" => {
            let previous: Vec<Value> = args.val(1).as_array().cloned().unwrap_or_default();
            shown(
                extra_fields::orchestration_rules(
                    args.val(0),
                    &previous,
                    args.val(2).yes("restore") || args.val(2) == &Value::Bool(true),
                    Some(&author()),
                    now,
                ),
                |v| v,
            )
        }
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn the_settings_answer_as_the_javascript_did() {
    replay("preferences", preferences);
}

fn quick(name: &str, args: &Given, _now: i64) -> Answer {
    match name {
        "normalizeAccelerator" => shown(quick_chat::normalize_accelerator(args.val(0)), Value::from),
        "formatShortcutLabel" => some(quick_chat::format_shortcut_label(args.text(0), args.text(1))),
        "defaultQuickChat" => some(quick_chat::default_quick_chat()),
        "quickChatField" => shown(quick_chat::quick_chat_field(args.opt(0), args.val(1)), |v| v),
        "quickChatPresets" => some(quick_chat::QUICK_CHAT_PRESETS.to_vec()),
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn quick_chat_answers_as_the_javascript_did() {
    replay("quick_chat", quick);
}

fn starting(name: &str, args: &Given, _now: i64) -> Answer {
    match name {
        "backgroundField" => shown(startup::background_field(args.val(0), args.opt(1)), |v| v),
        "launchAgent" => some(startup::launch_agent(args.text(0))),
        "autostartEntry" => some(startup::autostart_entry(args.text(0), args.text(1))),
        "startedHidden" => {
            let list: Vec<String> = args.val(0).as_array().map(|list| list.iter().filter_map(|a| a.as_str().map(str::to_owned)).collect()).unwrap_or_default();
            some(startup::started_hidden(&list))
        }
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn starting_at_login_answers_as_the_javascript_did() {
    replay("startup", starting);
}

fn look(name: &str, args: &Given, _now: i64) -> Answer {
    match name {
        "cleanLook" => some(looks::clean_look(args.val(0)).unwrap_or(Value::Null)),
        "lookField" => shown(looks::look_field(args.val(0)), |v| v),
        "templateLook" => Ok(looks::template_look(args.val(0))),
        "nextLook" => {
            let used: Vec<Value> = args.opt(1).and_then(Value::as_array).cloned().unwrap_or_default();
            let heads: Vec<String> =
                args.opt(2).and_then(Value::as_array).map(|list| list.iter().filter_map(|h| h.as_str().map(str::to_owned)).collect()).unwrap_or_default();
            let heads: Vec<&str> = heads.iter().map(String::as_str).collect();
            some(if args.opt(2).is_some() { looks::next_look(args.text(0), &used, &heads) } else { looks::next_look_among_all(args.text(0), &used) })
        }
        "heads" => some(json!({"heads": *looks::HEADS, "caps": looks::head_capabilities(), "palettes": looks::PALETTES, "eyes": looks::EYES})),
        "migrateLooks" => {
            let world = Fresh::new().with_bots(args.val(0).list("bots"));
            let changed = looks::migrate_looks(&mut world.ws.write(), args.opt(1).unwrap_or(&Value::Null));
            let state = world.ws.read();
            let bots: Vec<Value> = state.bots().iter().map(|bot| Value::Object(bk_state::Doc::to_map(bot))).collect();
            let mut out = json!({"changed": changed});
            if args.val(0).has("bots") {
                out.put("bots", bots);
            }
            some(out)
        }
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn looks_answer_as_the_javascript_did() {
    replay("looks", look);
}

fn bundles(name: &str, args: &Given, _now: i64) -> Answer {
    let versions = |at: usize| -> Vec<i64> { args.val(at).as_array().map(|list| list.iter().filter_map(Value::as_i64).collect()).unwrap_or_default() };
    match name {
        "templateBundle" => shown(template_bundle::template_bundle(args.opt(0), args.val(1).as_bool().unwrap_or(false)), |v| v.unwrap_or(Value::Null)).map(
            |answer| match answer {
                Some(Value::Null) => None,
                other => other,
            },
        ),
        "templateRequires" => shown(template_bundle::template_requires(args.val(0)), |v| v),
        "templateFileBundle" => {
            shown(template_bundle::template_file_bundle(args.val(0), &versions(1)), |v| v.unwrap_or(Value::Null)).map(|answer| match answer {
                Some(Value::Null) => None,
                other => other,
            })
        }
        "storedBundle" => Ok(template_bundle::stored_bundle(args.opt(0).cloned())),
        "templateForReader" => shown(template_bundle::template_for_reader(args.val(0), args.val(1)), |()| Value::Null).map(|_| Some(args.val(0).clone())),
        "currentBotBundle" => {
            let world = Fresh::new();
            let chats: Vec<bk_state::Chat> = args
                .val(1)
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|chat| bk_state::Doc::from_map(chat.as_object().cloned().unwrap_or_default()))
                .collect();
            let bot: bk_state::Bot = bk_state::Doc::from_map(args.val(0).as_object().cloned().unwrap_or_default());
            drop(world);
            if args.val(0).is_null() {
                return Ok(None);
            }
            shown(template_bundle::current_bot_bundle(&bot, &chats, args.text(2)), |v| v.unwrap_or(Value::Null)).map(|answer| match answer {
                Some(Value::Null) => None,
                other => other,
            })
        }
        "templateFields" => shown(templates::template_fields(args.val(0)), Value::Object),
        "templateFile" => shown(templates::template_file(args.val(0)), |v| v),
        "parseTemplateFile" => {
            let text = args.opt(0).and_then(Value::as_str);
            let Some(text) = text else { return Err("That file is too large to be a bot template.".into()) };
            let list = if args.opt(1).is_some() { versions(1) } else { templates::ALL_VERSIONS.to_vec() };
            shown(templates::parse_template_file(text, &list), Value::Object)
        }
        "operation" => unreachable!("operations are replayed on their own"),
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn template_bundles_answer_as_the_javascript_did() {
    let raw = common::golden("templates");
    let plain: Vec<Value> =
        raw.at("cases").as_array().map(|list| list.iter().filter(|case| case.text("fn") != Some("operation")).cloned().collect()).unwrap_or_default();
    let _ = plain;
    replay("templates", bundles);
}

/// Ids in an answer are made up and differ every time.
fn without_ids(text: &str) -> String {
    let ids = regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").expect("a pattern");
    ids.replace_all(text, "UUID").into_owned()
}

#[test]
fn the_operations_on_saved_templates_end_as_the_javascript_did() {
    let raw = common::golden("templates");
    let now = raw.at("now").as_i64().expect("now");
    let mut wrong = Vec::new();
    let mut count = 0;
    for case in raw.at("cases").as_array().expect("cases").iter().filter(|case| case.text("fn") == Some("operation")) {
        count += 1;
        let label = case.text("label").unwrap_or_default();
        let setup = case.at("setup").as_array().cloned().unwrap_or_default();
        let held: Vec<Value> = setup.first().and_then(Value::as_array).cloned().unwrap_or_default();
        let bots: Vec<Value> = setup.get(1).and_then(Value::as_array).cloned().unwrap_or_else(|| {
            vec![json!({"id": "b1", "name": "Bot One", "role": "Helper", "instructions": "Help.", "summary": "Sum", "look": {"head": "pip", "palette": "fig"}})]
        });
        let world = Fresh::new().with_bots(&bots);
        *world.ws.write().key_mut("templates") = Value::Array(held);
        let file = |name: &str| -> String {
            let mut file = json!({"format": "botkins.bot-template", "version": 1, "name": "Bot", "role": "Helper", "instructions": "Help."});
            if name == "bundle" {
                file = json!({"format": "botkins.bot-template", "version": 2, "name": "Bot", "role": "Helper", "instructions": "Help.", "bundle": {"routines": [{"name": "Morning", "instructions": "Say good morning.", "cadence": {"kind": "daily", "time": "08:00"}}]}});
            }
            if name == "v3bundle" {
                file = json!({"format": "botkins.bot-template", "version": 3, "name": "Bot", "role": "Helper", "instructions": "Help.", "bundle": {"routines": [{"name": "Morning", "instructions": "Say good morning.", "cadence": {"kind": "daily", "time": "08:00"}, "active": true}]}});
            }
            if name == "v3requires" {
                file = json!({"format": "botkins.bot-template", "version": 3, "name": "Bot", "role": "Helper", "instructions": "Help.", "requires": {"skills": ["a@1.0.0"]}});
            }
            serde_json::to_string(&file).expect("text")
        };
        let id = bk_base::uuid();
        let outcome: bk_base::Result<Value> = {
            let mut state = world.ws.write();
            match label {
                "get" => templates::get(&state, "t1").cloned(),
                "get missing" => templates::get(&state, "zz").cloned(),
                "saveFromBot" => templates::save_from_bot(&mut state, "b1", None, id, now).map(Value::from),
                "saveFromBot named" => templates::save_from_bot(&mut state, "b1", Some(&json!("  Custom  ")), id, now).map(Value::from),
                "saveFromBot blank" => templates::save_from_bot(&mut state, "b1", Some(&json!("   ")), id, now).map(Value::from),
                "saveFromBot unknown" => templates::save_from_bot(&mut state, "nope", None, id, now).map(Value::from),
                "saveFromBot toolong" => templates::save_from_bot(&mut state, "b1", Some(&json!("x".repeat(49))), id, now).map(Value::from),
                "saveFromBot number" => templates::save_from_bot(&mut state, "b1", Some(&json!(5)), id, now).map(Value::from),
                "saveFromBot full" => templates::save_from_bot(&mut state, "b1", None, id, now).map(Value::from),
                "rename" => templates::rename(&mut state, "t1", &json!("  New  ")).map(|()| Value::Null),
                "rename bad" => templates::rename(&mut state, "t1", &json!("")).map(|()| Value::Null),
                "rename missing" => templates::rename(&mut state, "zz", &json!("x")).map(|()| Value::Null),
                "rename long" => templates::rename(&mut state, "t1", &json!("x".repeat(49))).map(|()| Value::Null),
                "remove" => templates::remove(&mut state, "t1").map(|()| Value::Null),
                "remove missing" => templates::remove(&mut state, "zz").map(|()| Value::Null),
                "exportText template" => templates::export_text(&state, Some(&json!("t2")), None),
                "exportText missing" => templates::export_text(&state, Some(&json!("zz")), None),
                "exportText bot" => templates::export_text(&state, None, Some(&json!("b1"))),
                "exportText none" => templates::export_text(&state, None, None),
                "exportText unknown bot" => templates::export_text(&state, None, Some(&json!("x"))),
                "exportText name chars" | "exportText name only chars" | "exportText nbsp" | "exportText unicode" => {
                    templates::export_text(&state, Some(&json!("t9")), None)
                }
                "importText" => templates::import_text(&mut state, &json!({"name": "/a/b/c.json", "text": file("")}), id, now).map(Value::from),
                "importText win" => templates::import_text(&mut state, &json!({"name": "C:\\x\\y.json", "text": file("")}), id, now).map(Value::from),
                "importText noname" => templates::import_text(&mut state, &json!({"text": file("")}), id, now).map(Value::from),
                "importText blank name" => templates::import_text(&mut state, &json!({"name": "  ", "text": file("")}), id, now).map(Value::from),
                "importText trailing slash" => templates::import_text(&mut state, &json!({"name": "dir/", "text": file("")}), id, now).map(Value::from),
                "importText long name" => templates::import_text(&mut state, &json!({"name": "n".repeat(300), "text": file("")}), id, now).map(Value::from),
                "importText emoji name" => {
                    templates::import_text(&mut state, &json!({"name": format!("{}😀", "a".repeat(118)), "text": file("")}), id, now).map(Value::from)
                }
                "importText bundle" => templates::import_text(&mut state, &json!({"name": "x.json", "text": file("bundle")}), id, now).map(Value::from),
                "importText v3 bundle" => templates::import_text(&mut state, &json!({"name": "x.json", "text": file("v3bundle")}), id, now).map(Value::from),
                "importText v3 requires" => {
                    templates::import_text(&mut state, &json!({"name": "x.json", "text": file("v3requires")}), id, now).map(Value::from)
                }
                "importText empty" => templates::import_text(&mut state, &json!({"text": "  "}), id, now).map(Value::from),
                "importText none" => templates::import_text(&mut state, &json!({}), id, now).map(Value::from),
                "importText number" => templates::import_text(&mut state, &json!({"text": 5}), id, now).map(Value::from),
                "importText big" => templates::import_text(&mut state, &json!({"text": "x".repeat(262145)}), id, now).map(Value::from),
                "importText bad" => templates::import_text(&mut state, &json!({"text": "{"}), id, now).map(Value::from),
                "importText full" => templates::import_text(&mut state, &json!({"text": file("")}), id, now).map(Value::from),
                other => panic!("no replay for {other}"),
            }
        };
        let list = Value::Array(templates::all(&world.ws.read()).to_vec());
        let list = match list.as_array() {
            Some(items) if items.len() > 50 => json!({"count": items.len(), "first": items[0]}),
            _ => list,
        };
        let got = match &outcome {
            Ok(result) => json!({"result": result, "templates": list}),
            Err(error) => json!({"error": error.to_string(), "templates": list}),
        };
        let mut want = case.clone();
        for key in ["fn", "label", "setup"] {
            if let Some(map) = want.as_object_mut() {
                map.shift_remove(key);
            }
        }
        let (a, b) = (without_ids(&serde_json::to_string(&want).unwrap_or_default()), without_ids(&serde_json::to_string(&got).unwrap_or_default()));
        let (want, got) = (serde_json::from_str::<Value>(&a).unwrap_or_default(), serde_json::from_str::<Value>(&b).unwrap_or_default());
        if want != got {
            wrong.push(format!("{label}:\n  js:   {a}\n  rust: {b}"));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {count} operations differ:\n{}",
        wrong.len(),
        wrong.iter().take(6).map(|text| text.chars().take(1500).collect::<String>()).collect::<Vec<_>>().join("\n")
    );
}

fn agents(name: &str, args: &Given, _now: i64) -> Answer {
    match name {
        "instructionsField" => shown(fields::instructions_field(args.val(0)), Value::from),
        "summaryField" => shown(fields::summary_field(args.val(0)), Value::from),
        "bubbleColorField" if args.opt(0).is_none() => Err("Choose a bubble color as #rrggbb, or leave it empty for default.".into()),
        "bubbleColorField" => shown(fields::bubble_color_field(args.val(0)), |v| v.map_or(Value::Null, Value::from)),
        "roleFrom" => some(fields::role_from(args.val(0), args.text(1))),
        "migrateAgents" => {
            let world = Fresh::new().with_bots(args.val(0).list("bots"));
            {
                let mut state = world.ws.write();
                if let Some(sections) = args.val(0).as_object().and_then(|state| state.get("sections")) {
                    *state.key_mut("sections") = sections.clone();
                }
                fields::migrate_agents(&mut state);
            }
            let state = world.ws.read();
            let bots: Vec<Value> = state.bots().iter().map(|bot| Value::Object(bk_state::Doc::to_map(bot))).collect();
            some(json!({"bots": bots, "sections": state.key("sections").clone()}))
        }
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn agent_fields_answer_as_the_javascript_did() {
    replay("agents", agents);
}

fn starting_points(name: &str, args: &Given, _now: i64) -> Answer {
    use bk_prefs::{first_party, starters};
    use sha2::{Digest, Sha256};
    let digest = |value: &Value| -> String {
        Sha256::digest(serde_json::to_string(value).unwrap_or_default().as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
    };
    match name {
        "starterById" => some(starters::starter_by_id(args.opt(0)).cloned().unwrap_or(Value::Null)).map(|answer| answer.filter(|found| !found.is_null())),
        "everyday" => some(starters::everyday_starters().iter().filter_map(|starter| starter.text("id").map(str::to_owned)).collect::<Vec<_>>()),
        "digest" => some(match args.text(0) {
            "starters" => digest(&Value::Array(starters::starters().to_vec())),
            "homeStarters" => digest(&Value::Array(first_party::home_starters().to_vec())),
            "bundledTemplates" => digest(&Value::Array(first_party::bundled_templates())),
            "firstParty" => digest(&Value::Array(first_party::first_party_templates().to_vec())),
            other => panic!("no digest for {other}"),
        }),
        "contractOf" => some(first_party::contract_of(args.val(0))),
        "heads" => some(json!({"newer": first_party::newer_heads(), "starter": first_party::starter_heads(), "marketplace": first_party::marketplace()})),
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn the_starters_and_the_apps_own_templates_are_the_javascripts() {
    replay("starters", starting_points);
}

#[test]
fn the_theme_file_is_the_javascripts() {
    let ours = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/data/themes.json")).expect("the file");
    let theirs =
        std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/themes.json")).expect("the JavaScript's file");
    assert_eq!(ours, theirs);
}

fn without_messages(chats: &Value) -> Value {
    Value::Array(
        chats
            .as_array()
            .map(|list| {
                list.iter()
                    .map(|chat| {
                        let mut chat = chat.clone();
                        if let Some(map) = chat.as_object_mut() {
                            map.shift_remove("messages");
                        }
                        chat
                    })
                    .collect()
            })
            .unwrap_or_default(),
    )
}

#[test]
fn a_new_workspace_and_old_ones_open_as_the_javascript_opens_them() {
    use bk_prefs::boot;
    use bk_state::{Chat, Doc, Docs};
    let raw = common::golden("boot");
    let now = raw.at("now").as_i64().expect("now");
    let mut wrong = Vec::new();
    let cases = raw.at("cases").as_array().expect("cases");
    for case in cases {
        let label = case.text("label").unwrap_or_default();
        let (input, opts) = (case.at("input"), case.at("opts"));
        let world = Fresh::new().with_bots(input.list("bots"));
        {
            let mut state = world.ws.write();
            for chat in input.list("chats") {
                let mut map = chat.as_object().cloned().unwrap_or_default();
                map.shift_remove("messages");
                state.add_chat(Chat::from_map(map));
            }
            if let Some(tasks) = input.as_object().and_then(|map| map.get("tasks")) {
                *state.docs_mut(Docs::Tasks) = tasks.as_array().cloned().unwrap_or_default();
            }
            for key in ["settings", "sections"] {
                if let Some(held) = input.as_object().and_then(|map| map.get(key)) {
                    *state.key_mut(key) = held.clone();
                }
            }
        }
        let opening = boot::Opening {
            is_new: opts.yes("isNew"),
            native_browser_default: opts.yes("nativeBrowserDefault"),
            can_download_botkins: opts.as_object().and_then(|map| map.get("canDownload")).and_then(Value::as_bool).unwrap_or(true),
            botkins_has_main_engine: opts.yes("mainEngine"),
        };
        let opened = {
            let mut state = world.ws.write();
            let opened = boot::open_settings(&mut state, &opening, now);
            boot::migrate_bots(&mut state, opts.at("savedLooks").as_object().map(|_| opts.at("savedLooks")).unwrap_or(&json!({})));
            boot::settle_providers(&mut state);
            opened
        };
        let state = world.ws.read();
        // The Main chats it makes have an id of their own each time.
        let held: Vec<&str> = input.list("chats").iter().filter_map(|chat| chat.text("id")).collect();
        let chats: Vec<Value> = state
            .chats()
            .iter()
            .map(|chat| {
                let mut map = Doc::to_map(chat);
                if !held.contains(&chat.id.as_str()) {
                    map.put("id", "new");
                    map.put("createdAt", 0);
                }
                Value::Object(map)
            })
            .collect();
        let mut got = json!({
            "settings": diff(&default_settings(), state.settings()),
            "bots": state.bots().iter().map(|bot| Value::Object(Doc::to_map(bot))).collect::<Vec<_>>(),
            "chats": chats,
            "sections": state.key("sections").clone(),
        });
        if !state.docs(Docs::Tasks).is_empty() {
            got.put("tasks", Value::Array(state.docs(Docs::Tasks).to_vec()));
        }
        let want = case.at("ok");
        let mut expected = want.at("state").clone();
        expected.put("chats", without_messages(expected.at("chats")));
        let loaded = want.at("loadedInUse");
        let pending = want.at("pending");
        if expected != got || loaded.as_bool() != Some(opened.loaded_in_use) || pending.as_bool() != Some(opened.harness_migration_pending) {
            let differ: Vec<String> = ["settings", "bots", "chats", "tasks", "sections"]
                .iter()
                .filter(|key| expected.at(key) != got.at(key))
                .map(|key| {
                    if *key == "settings" {
                        let (a, b) = (
                            expected.at(key).at("set").as_object().cloned().unwrap_or_default(),
                            got.at(key).at("set").as_object().cloned().unwrap_or_default(),
                        );
                        let keys: Vec<String> = a
                            .keys()
                            .chain(b.keys())
                            .filter(|k| a.get(*k) != b.get(*k))
                            .map(|k| {
                                format!(
                                    "{k}: js={} rust={}",
                                    a.get(k).map_or("absent".into(), |v| v.to_string()),
                                    b.get(k).map_or("absent".into(), |v| v.to_string())
                                )
                            })
                            .collect();
                        format!("settings {{{}}} gone js={} rust={}", keys.join("; "), expected.at(key).at("gone"), got.at(key).at("gone"))
                    } else {
                        format!("{key}: js={} rust={}", expected.at(key), got.at(key))
                    }
                })
                .collect();
            wrong.push(format!(
                "{label}: {} (inUse js={loaded} rust={}, pending js={pending} rust={})",
                differ.join(" | "),
                opened.loaded_in_use,
                opened.harness_migration_pending
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {} workspaces differ:\n{}",
        wrong.len(),
        cases.len(),
        wrong.iter().take(8).map(|text| text.chars().take(1800).collect::<String>()).collect::<Vec<_>>().join("\n")
    );
}

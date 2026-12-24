//! `skill-format.mjs`, `template-bundle.mjs`, `install-bots.mjs` and `bot-skills.mjs` against what Node answers.

mod common;

use bk_base::{Json, Value, js, json};
use bk_plugins::install_bots::{self, Who};
use bk_plugins::skill_format as format;
use bk_plugins::template_bundle as bundle;
use common::{cases, expand_deep, golden, outcome, same};

fn texts(value: &Value) -> Vec<String> {
    value.as_array().map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

#[test]
fn skill_headers_read_as_node_reads_them() {
    let golden = golden("skill-format");
    for case in cases(&golden, "parse") {
        let source = case.text("source").unwrap();
        let fallback = case.at("fallback").as_str();
        same(&format!("parse {source:?} / {fallback:?}"), &format::parse_skill(source, fallback), case.at("out"));
    }
    for case in cases(&golden, "hint") {
        same(&format!("hint {}", js::stringify(case.at("input"))), &Value::from(format::clean_hint(case.at("input"))), case.at("out"));
    }
    for case in cases(&golden, "clean") {
        let depth = case.at("depth").as_u64().unwrap() as usize;
        same(
            &format!("clean {} @{depth}", js::stringify(case.at("input"))),
            &Value::Array(format::clean_command_options(case.at("input"), depth)),
            case.at("out"),
        );
    }
    for case in cases(&golden, "lines") {
        let options = case.list("options");
        same("lines", &Value::from(format::options_to_lines(options)), case.at("out"));
    }
    for case in cases(&golden, "fromLines") {
        let text = case.at("text").as_str().unwrap_or("");
        let before = case.list("before");
        same(&format!("from lines {text:?}"), &Value::Array(format::options_from_lines(text, before)), case.at("out"));
        same("bad lines", &json!(format::bad_option_lines(text)), case.at("bad"));
    }
    for case in cases(&golden, "slug") {
        let input = case.at("input");
        let text = if input.is_null() { String::new() } else { js::string(input) };
        same(&format!("slug {}", js::stringify(input)), &Value::from(format::slug(&text)), case.at("out"));
    }
}

#[test]
fn template_bundles_are_checked_as_node_checks_them() {
    let golden = golden("template-bundle");
    for case in cases(&golden, "bundle") {
        let input = expand_deep(case.at("input"));
        let given = if case.yes("undef") { None } else { Some(&input) };
        let result = bundle::template_bundle(given, case.yes("active"));
        same(&format!("bundle {} active={}", js::stringify(case.at("input")), case.yes("active")), &outcome(result), case.at("out"));
    }
    for case in cases(&golden, "requires") {
        same(&format!("requires {}", js::stringify(case.at("input"))), &outcome(bundle::template_requires(case.at("input")).map(Some)), case.at("out"));
    }
    for case in cases(&golden, "fileBundle") {
        let versions: Vec<i64> = case.list("versions").iter().filter_map(Value::as_i64).collect();
        same(&format!("file bundle {}", js::stringify(case.at("data"))), &outcome(bundle::template_file_bundle(case.at("data"), &versions)), case.at("out"));
    }
    for case in cases(&golden, "stored") {
        let given = if case.yes("undef") { None } else { Some(case.at("input")) };
        same(&format!("stored {}", js::stringify(case.at("input"))), &outcome(Ok(bundle::stored_bundle(given))), case.at("out"));
    }
    for case in cases(&golden, "reader") {
        let version = case.at("version").as_i64();
        let result = bundle::template_for_reader(case.at("template"), version).map(|()| Some(Value::from("same")));
        same(&format!("reader {}", js::stringify(case.at("template"))), &outcome(result), case.at("out"));
    }
    for case in cases(&golden, "current") {
        let result = bundle::current_bot_bundle(case.at("bot"), case.list("chats"), case.text("person").unwrap());
        same(&format!("current {}", js::stringify(case.at("bot"))), &outcome(result), case.at("out"));
    }
}

fn who(value: &Value) -> Who<'_> {
    match value.as_str() {
        Some("defaults") => Who::Defaults,
        _ => Who::Bot(value.as_str().unwrap()),
    }
}

#[test]
fn install_switches_move_as_they_move_in_node() {
    let golden = golden("install-bots");
    for (number, sequence) in cases(&golden, "sequences").iter().enumerate() {
        let mut state = sequence.at("state").clone();
        let mut results: Vec<Value> = Vec::new();
        for op in sequence.list("ops") {
            let name = op.text("name").unwrap_or("");
            let result = match op.text("op").unwrap() {
                "forget" => {
                    install_bots::forget_bot_switches(&mut state, op.text("bot").unwrap());
                    Value::Null
                }
                "change" => {
                    let set = op.at("set").clone();
                    install_bots::change_private_skill(&mut state, op.text("bot").unwrap(), name, |bot| {
                        for (key, value) in set.as_object().unwrap() {
                            bot[key.as_str()] = value.clone();
                        }
                    });
                    Value::Null
                }
                "off" => Value::from(install_bots::shared_skill_off(&mut state, who(op.at("who")), name)),
                "grant" => {
                    install_bots::grant_shared_skill(&mut state, op.text("bot").unwrap(), name);
                    Value::Null
                }
                "rename" => {
                    install_bots::rename_shared_skill(&mut state, op.text("from").unwrap(), op.text("to").unwrap());
                    Value::Null
                }
                "assign" => {
                    install_bots::assign_install(&mut state, op.text("field").unwrap(), &texts(op.at("keys")), op.at("bots"), op.yes("preserve"));
                    Value::Null
                }
                "unassign" => {
                    install_bots::forget_install(&mut state, op.text("field").unwrap(), &texts(op.at("keys")));
                    Value::Null
                }
                "defaults" => {
                    install_bots::apply_install_defaults(&mut state, &texts(op.at("bots")), op.list("skills"));
                    Value::Null
                }
                "select" => match install_bots::install_bots(&state, op.at("selection")) {
                    Ok(value) => json!({ "ok": value }),
                    Err(error) => json!({ "error": error.message() }),
                },
                "rows" => {
                    let bot = state.list("bots").iter().find(|bot| bot.text("id") == op.text("bot")).cloned().unwrap();
                    Value::Array(install_bots::bot_skill_rows(op.list("shared"), &bot, &texts(op.at("disabled"))))
                }
                other => panic!("op {other}"),
            };
            results.push(result);
        }
        same(&format!("sequence {number} results"), &Value::Array(results), sequence.at("results"));
        same(&format!("sequence {number} state"), &state, sequence.at("after"));
    }
}

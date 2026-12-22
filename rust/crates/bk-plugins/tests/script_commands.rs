//! `script-commands.mjs` against what Node answers.

mod common;

use bk_base::{Json, Value, js, json};
use bk_plugins::script_commands as sc;
use common::{expand_deep, golden, same, shrink};

fn run(result: bk_base::Result<Value>) -> Value {
    match result {
        Ok(value) => json!({ "ok": shrink(value) }),
        Err(error) => json!({ "error": error.message() }),
    }
}

fn typed(found: Option<sc::Typed>) -> Value {
    found.map_or(Value::Null, |found| json!({ "name": found.name, "args": found.args }))
}

#[test]
fn constants_and_names() {
    let golden = golden("script-commands");
    let constants = golden.at("constants");
    same("reserved", &json!(sc::RESERVED_COMMANDS), constants.at("reserved"));
    assert_eq!(sc::SCRIPT_FILE, constants.text("file").unwrap());
    assert_eq!(sc::SCRIPT_KIND, constants.text("kind").unwrap());
    assert_eq!(sc::SCRIPT_COMMANDS_CAPABILITY, constants.text("capability").unwrap());
    assert_eq!(sc::SCRIPT_LENGTH as u64, constants.at("length").as_u64().unwrap());
    for pair in constants.list("nameOk") {
        assert_eq!(sc::is_script_name(pair[0].as_str().unwrap()), pair[1].as_bool().unwrap(), "{pair}");
    }
    for case in golden.list("hash") {
        same("hash", &Value::from(sc::hash_script(case.text("script").unwrap())), case.at("out"));
    }
}

#[test]
fn what_is_saved_is_checked_and_hashed_as_node_does() {
    let golden = golden("script-commands");
    for case in golden.list("clean") {
        let fields = expand_deep(case.at("fields"));
        same(&format!("clean {}", js::stringify(case.at("fields"))), &run(sc::clean_script_command(&fields)), case.at("out"));
    }
    for case in golden.list("revision") {
        let fields = expand_deep(case.at("fields"));
        same(&format!("revision {}", js::stringify(case.at("fields"))), &run(sc::script_revision(&fields).map(Value::from)), case.at("out"));
    }
    for case in golden.list("skillFile") {
        same("skill file", &Value::from(sc::script_skill_file(case.at("fields"))), case.at("out"));
    }
    for case in golden.list("shown") {
        same("shown script", &Value::from(sc::shown_script(case.text("script").unwrap())), case.at("out"));
    }
    for case in golden.list("kind") {
        same(&format!("kind {}", js::stringify(case.at("source"))), &Value::from(sc::command_kind(case.text("source").unwrap())), case.at("out"));
    }
}

#[test]
fn what_is_typed_and_offered() {
    let golden = golden("script-commands");
    for case in golden.list("match") {
        let prompt = match case.at("prompt") {
            Value::Null => String::new(),
            Value::String(text) => text.clone(),
            Value::Object(_) => String::new(),
            other => js::string(other),
        };
        same(&format!("match {}", js::stringify(case.at("prompt"))), &typed(sc::match_script_command(&prompt)), case.at("out"));
    }
    for case in golden.list("names") {
        let choices = if case.at("choices").get("undef").is_some() { Value::Null } else { case.at("choices").clone() };
        same("names", &json!({ "ok": sc::command_names(&choices) }), case.at("out"));
    }
    for case in golden.list("choice") {
        same("choice", &sc::script_choice(&expand_deep(case.at("fields"))), case.at("out"));
    }
    for case in golden.list("invocation") {
        let names: Vec<&str> = case.texts("names");
        same(&format!("invocation {}", case.at("text")), &typed(sc::script_invocation(&names, case.text("text").unwrap())), case.at("out"));
    }
    for case in golden.list("lines") {
        let typed = sc::Typed { name: case.at("typed").text("name").unwrap().to_owned(), args: case.at("typed").text("args").unwrap().to_owned() };
        same("invocation lines", &json!(sc::invocation_lines(&typed, case.at("script").as_str())), case.at("out"));
    }
}

#[test]
fn what_a_script_is_handed_and_answers() {
    let golden = golden("script-commands");
    for case in golden.list("env") {
        let env: Vec<(String, String)> =
            case.at("env").as_object().unwrap().iter().map(|(name, value)| (name.clone(), value.as_str().unwrap().to_owned())).collect();
        let kept: Vec<Value> = sc::scrubbed_environment(env).into_iter().map(|(name, value)| json!([name, value])).collect();
        same("environment", &Value::Array(kept), case.at("out"));
    }
    for case in golden.list("reply") {
        let result = expand_deep(case.at("result"));
        let reply = sc::script_reply("deploy", &result);
        let out = if js::len(&reply) > 400 { shrink(Value::from(reply)) } else { Value::from(reply) };
        same(&format!("reply {}", js::stringify(case.at("result")).chars().take(100).collect::<String>()), &out, case.at("out"));
    }
}

//! Replays what the real JavaScript modules answered (tests/golden/*.json, written by
//! tests/generate.mjs) and compares. A key's place counts too: it is compared as written.

use bk_base::json::{Json, Value, json};
use bk_fleet::*;

fn load(name: &str) -> Value {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"))).expect("golden is JSON")
}

fn same(label: &str, got: &Value, want: &Value) {
    let (got, want) = (serde_json::to_string(got).unwrap(), serde_json::to_string(want).unwrap());
    assert_eq!(got, want, "{label}");
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().expect("a list").iter().map(|item| item.as_str().expect("text").to_owned()).collect()
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|name| (*name).to_owned()).collect()
}

#[test]
fn the_name_tables_are_the_javascripts() {
    let golden = load("tables");
    assert_eq!(names(tables::RETURNS_SCOPED_ID), strings(golden.at("returnsScoped")));
    assert_eq!(names(tables::PEOPLE_GRAPH_CALLS), strings(golden.at("people")));
    assert_eq!(names(tables::HOST_SCOPED_CALLS), strings(golden.at("hostScoped")));
    assert_eq!(names(tables::SETTINGS_ONLY), strings(golden.at("settingsOnly")));
    assert_eq!(names(tables::FIRST_ID_ONLY_ROUTED), strings(golden.at("firstOnly")));
    assert_eq!(owner_calls().iter().map(|name| (*name).to_owned()).collect::<Vec<_>>(), strings(golden.at("ownerCalls")));
    assert_eq!(shared_calls().iter().map(|name| (*name).to_owned()).collect::<Vec<_>>(), strings(golden.at("sharedCalls")));
    for entry in golden.list("routes") {
        let name = entry[0].as_str().unwrap();
        let got = owner_route(name).map(|route| {
            let mut value = json!({ "name": route.name, "capability": route.capability });
            if route.shared {
                value["shared"] = json!(true);
            }
            value
        });
        same(name, &got.unwrap_or(Value::Null), &entry[1]);
    }
    let pairs = |list: &[(&str, &str)]| -> Value { Value::Object(list.iter().map(|(a, b)| ((*a).to_owned(), Value::from(*b))).collect()) };
    same("dialog", &pairs(DIALOG_CALLS), golden.at("dialogCalls"));
    same("live", &pairs(LIVE_CALLS), golden.at("liveCalls"));
    same("local only", &pairs(LOCAL_ONLY), golden.at("localOnly"));
    assert_eq!(Some(OWNER_ONLY), golden.at("ownerOnly").as_str());
    for entry in golden.list("updateHost") {
        assert_eq!(Some(update_host(entry[0].as_str().unwrap()).as_str()), entry[1].as_str());
    }
    let prefixes = golden.at("prefixes");
    assert_eq!(Some(LOCAL_HOST_ID), prefixes[0].as_str());
    assert_eq!(Some(SCOPED_PREFIX), prefixes[1].as_str());
    assert_eq!(Some(MERGED_BUILTIN_PREFIX), prefixes[2].as_str());
    assert_eq!(names(&LEARNING_POLICY_METHODS), strings(&prefixes[3]));
}

fn golden_remotes() -> Vec<Value> {
    json!([
        { "host": { "id": "h2" }, "snapshot": { "settings": { "s": 1 }, "team": { "t": 1 }, "adminMode": true, "mcpServers": [1], "plugins": [], "skills": [], "providers": [{ "p": 1 }], "remotePhones": [], "macTools": { "m": 1 }, "hooks": { "h": 1 }, "proactive": { "enabled": true, "chatMode": "main", "bots": { "x": 1 } }, "extra": 5 } },
        { "host": { "id": "h3" }, "snapshot": { "settings": null, "proactive": { "enabled": false }, "hooks": 0 } },
        { "host": { "id": "h4" }, "snapshot": {} },
        { "host": {}, "snapshot": {} }
    ])
    .as_array()
    .unwrap()
    .clone()
}

fn checked(label: &Value, got: bk_base::Result<()>, want: &Value) {
    match (got, want.text("error")) {
        (Ok(()), None) => {}
        (Err(error), Some(want)) => assert_eq!(error.message(), want, "{label}"),
        (got, want) => panic!("{label}: {got:?} vs {want:?}"),
    }
}

#[test]
fn ids_are_scoped_and_read_back_as_the_javascript_does() {
    let golden = load("ids");
    for case in golden.list("ids") {
        let id = case.text("id").unwrap();
        let parsed = parse_scoped_id(id).map_or(Value::Null, |parsed| json!({ "hostId": parsed.host_id, "rawId": parsed.raw_id }));
        same(id, &parsed, case.at("parsed"));
        assert_eq!(unscope_id(id), case.text("unscoped").unwrap(), "{id}");
        assert_eq!(host_of_id(id), case.text("host").unwrap(), "{id}");
        assert_eq!(is_scoped_id(id), case.flag("scoped").unwrap(), "{id}");
        assert_eq!(parse_merged_builtin_space_id(id).map(str::to_owned), case.text("merged").map(str::to_owned), "{id}");
        assert_eq!(is_merged_builtin_space_id(id), case.flag("isMerged").unwrap(), "{id}");
    }
    for case in golden.list("scope") {
        let (host, raw) = (case.text("host").unwrap(), case.text("raw").unwrap());
        let made = scope_id(host, raw);
        assert_eq!(made, case.text("out").unwrap(), "{host} {raw}");
        let back = parse_scoped_id(&made).map_or(Value::Null, |parsed| json!({ "hostId": parsed.host_id, "rawId": parsed.raw_id }));
        same(&made, &back, case.at("back"));
    }
    for entry in golden.list("merged") {
        assert_eq!(merged_builtin_space_id(entry[0].as_str().unwrap()), entry[1].as_str().unwrap());
    }
    for case in golden.list("mergeable") {
        assert_eq!(is_mergeable_builtin_space(case.at("space")), case.flag("out").unwrap(), "{}", case.at("space"));
    }
    for case in golden.list("active") {
        let chosen = case.at("chosen").as_str();
        assert_eq!(active_settings_host_id(chosen, &golden_remotes()), case.text("out").unwrap(), "{chosen:?}");
    }
    for case in golden.list("view") {
        let got = settings_view_for(case.text("chosen").unwrap(), &golden_remotes()).unwrap_or(Value::Null);
        same("view", &got, case.at("out"));
    }
    for case in golden.list("settingsTarget") {
        let got = check_settings_target(case.at("guard"), case.text("host").unwrap(), case.at("settings"), case.flag("member").unwrap());
        checked(case, got, case.at("out"));
    }
    for case in golden.list("learning") {
        let mut args = case.list("args").to_vec();
        let got = check_learning_target(&mut args, case.text("target").unwrap().to_owned(), case.flag("unified").unwrap());
        checked(case, got, case.at("out"));
        same("left", &Value::Array(args), case.at("left"));
    }
}

#[tokio::test]
async fn owner_arguments_and_answers_are_the_javascripts() {
    let golden = load("owner");
    for case in golden.list("args") {
        let (name, args) = (case.text("name").unwrap(), case.list("args"));
        match (owner_args(name, args, None), case.at("out").text("error")) {
            (Ok(got), None) => same(name, &Value::Array(got), case.at("out").at("ok")),
            (Err(error), Some(want)) => assert_eq!(error.message(), want),
            (got, want) => panic!("{name}: {got:?} vs {want:?}"),
        }
    }
    for case in golden.list("transcribe") {
        let bytes: Option<Vec<u8>> = case.at("bytes").as_array().map(|list| list.iter().map(|byte| byte.as_u64().unwrap() as u8).collect());
        let args: Vec<Value> = case.list("args").iter().map(|arg| if arg.is_array() && bytes.is_some() { Value::Null } else { arg.clone() }).collect();
        match (owner_args("transcribe", &args, bytes.as_deref()), case.at("out").text("error")) {
            (Ok(got), None) => same("transcribe", &Value::Array(got), case.at("out").at("ok")),
            (Err(error), Some(want)) => assert_eq!(error.message(), want),
            (got, want) => panic!("{case}: {got:?} vs {want:?}"),
        }
    }
    for case in golden.list("answers") {
        let name = case.text("name").unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let again = {
            let calls = calls.clone();
            move |call: &str, args: Vec<Value>| -> futures_util::future::BoxFuture<'static, bk_base::Result<Value>> {
                let (calls, call) = (calls.clone(), call.to_owned());
                Box::pin(async move {
                    calls.lock().unwrap().push(json!([call, args]));
                    Ok(json!({ "again": call }))
                })
            }
        };
        let given = if case.has("answer") { case.at("answer").clone() } else { json!({ "answer": 1 }) };
        match owner_answer(name, given, again).await.unwrap() {
            OwnerAnswer::Value(value) => same(name, &value, case.at("out")),
            OwnerAnswer::Nothing => assert!(case.at("out").is_null(), "{name}"),
            OwnerAnswer::Sample { audio, format, source } => {
                let want = case.at("out");
                let heard: Vec<Value> = audio.iter().map(|byte| Value::from(*byte)).collect();
                same("audio", &Value::Array(heard), want.at("audio"));
                same("format", &format, want.at("format"));
                same("source", &source, want.at("source"));
            }
        }
        if case.has("calls") {
            same(name, &Value::Array(calls.lock().unwrap().clone()), case.at("calls"));
        }
    }
}

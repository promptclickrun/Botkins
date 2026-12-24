//! Golden vectors from the real modules of the JavaScript host (`tests/generate.mjs`): the lines a
//! change leaves in the log, the settings, what the log hides, what an agent's identity may hold,
//! where everything is kept, a pairing code as text, and how spaces, panels, cards and tasks are shown.

#[cfg(unix)]
mod common;

use std::path::PathBuf;

use bk_base::{Json, Value, js, json};
use bk_control::{config, coverage, identity, logs, paths, qr};
#[cfg(unix)]
use bk_state::Docs;

fn golden(name: &str) -> Value {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    serde_json::from_slice(&std::fs::read(&file).unwrap_or_else(|error| panic!("{}: {error}", file.display()))).unwrap()
}

/// FNV-1a over the bytes, 64 bits, as 16 hex digits (`fnv64` of `generate.mjs`).
fn fnv64(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Checks a grid of answers against what the JavaScript gave: how many, the hash, and the first few in full.
fn check_grid(name: &str, want: &Value, answers: &[Value]) {
    let lines: Vec<String> = answers.iter().map(js::stringify).collect();
    let samples = want["samples"].as_array().cloned().unwrap_or_default();
    for (index, sample) in samples.iter().enumerate() {
        assert_eq!(js::stringify(&answers[index]), js::stringify(sample), "{name}: answer {index}");
    }
    assert_eq!(lines.len() as u64, want["count"].as_u64().unwrap(), "{name}: how many");
    assert_eq!(fnv64(&lines.join("\n")), want["hash"].as_str().unwrap(), "{name}: the answers differ somewhere past the first few");
}

/// A fixture: a JSON value, `{ k: kind }` for an object with every property filled one way, or `{ r: [text, n] }` for repeated text.
fn build(recipe: &Value, props: &[String]) -> Value {
    if let Some(map) = recipe.as_object() {
        if let Some(kind) = map.get("k").and_then(Value::as_str) {
            let mut object = bk_base::Map::new();
            for (index, prop) in props.iter().enumerate() {
                let value = match kind {
                    "str" => json!(format!("v-{prop}")),
                    "num" => json!(3),
                    "true" => json!(true),
                    "empty" => json!(""),
                    "nested" => json!({"id": format!("i-{prop}"), "name": format!("n-{prop}"), "title": format!("t-{prop}"), "number": 4}),
                    "arr" => json!([format!("a-{prop}"), "b"]),
                    "mixed" => match index % 3 {
                        0 => json!(format!("s-{prop}")),
                        1 => json!(index),
                        _ => json!(index % 2 == 0),
                    },
                    other => panic!("a kind of fixture that is not known: {other}"),
                };
                object.insert(prop.clone(), value);
            }
            return Value::Object(object);
        }
        if let Some(repeat) = map.get("r").and_then(Value::as_array) {
            return json!(repeat[0].as_str().unwrap().repeat(repeat[1].as_u64().unwrap() as usize));
        }
    }
    recipe.clone()
}

#[test]
fn the_tables_name_the_same_calls_as_the_javascript() {
    let want = golden("coverage-keys");
    let names = |key: &str| -> Vec<String> { want[key].as_array().unwrap().iter().map(|name| name.as_str().unwrap().to_owned()).collect() };
    let mut changes: Vec<&str> = coverage::CHANGES.keys().copied().collect();
    changes.sort_unstable();
    let mut wanted = names("changes");
    wanted.sort_unstable();
    assert_eq!(changes, wanted);
    let mut reads: Vec<&str> = coverage::READS.to_vec();
    reads.sort_unstable();
    reads.dedup();
    let mut wanted = names("reads");
    wanted.dedup();
    // There is one harness, so there are none to list.
    wanted.retain(|name| name != "preferences.harnesses");
    assert_eq!(reads, wanted);
    assert_eq!(coverage::LOGS_ITSELF.to_vec(), names("logsItself"));
}

#[test]
fn a_change_leaves_the_same_line_in_the_log_for_every_call_and_every_shape_of_what_it_was_given() {
    let want = golden("coverage");
    let props: Vec<String> = want["props"].as_array().unwrap().iter().map(|prop| prop.as_str().unwrap().to_owned()).collect();
    let pool: Vec<Value> = want["pool"].as_array().unwrap().iter().map(|recipe| build(recipe, &props)).collect();
    let values: Vec<Value> = want["values"].as_array().unwrap().iter().map(|recipe| build(recipe, &props)).collect();
    let mut calls: Vec<Vec<usize>> = vec![vec![]];
    calls.extend((0..pool.len()).map(|first| vec![first]));
    for first in 0..pool.len() {
        for second in 0..pool.len() {
            calls.push(vec![first, second]);
        }
    }
    let args: Vec<Vec<Value>> = calls.iter().map(|indexes| indexes.iter().map(|index| pool[*index].clone()).collect()).collect();
    let mut failed = Vec::new();
    for method in want["methods"].as_object().unwrap().keys() {
        let expected = &want["methods"][method.as_str()];
        let skipped: Vec<usize> = expected["throwingValues"].as_array().unwrap().iter().map(|index| index.as_u64().unwrap() as usize).collect();
        // The JavaScript throws for a value of the wrong shape (`result.added.join` of a string): nothing in the host answers one.
        assert_eq!(expected["throws"].as_u64().unwrap() as usize, skipped.len() * args.len(), "{method}: the throwing combinations");
        let mut text = String::new();
        for (a, given) in args.iter().enumerate() {
            for (v, value) in values.iter().enumerate() {
                if skipped.contains(&v) {
                    continue;
                }
                let failure = value == &json!("FAIL");
                let line = match coverage::change_line(method, given, (!failure).then_some(value)) {
                    Some(line) if failure => format!("Tried from the command line: {line} (it failed)"),
                    Some(line) => format!("Changed from the command line: {line}"),
                    None => "-".into(),
                };
                text.push_str(&format!("{a}:{v}:{line}\n"));
            }
        }
        if fnv64(&text) != expected["hash"].as_str().unwrap() {
            failed.push(method.clone());
        }
    }
    assert!(failed.is_empty(), "these calls leave another line than the JavaScript does: {failed:?}");
}

fn tried(work: Result<Value, String>) -> Value {
    match work {
        Ok(value) => json!({"ok": value}),
        Err(message) => json!({"error": message}),
    }
}

#[test]
fn the_settings_are_checked_parsed_and_changed_as_the_javascript_does() {
    let want = golden("config");
    let keys: Vec<&str> = config::SETTINGS.iter().map(|setting| setting.key).collect();
    let probes: Vec<Value> = [
        json!(true),
        json!(false),
        json!(0),
        json!(1),
        json!(5),
        json!(99),
        json!(100),
        json!(65535),
        json!(65536),
        json!(-1),
        json!(1.5),
        json!("x"),
        json!(""),
        json!("server.example.com"),
        json!("a b"),
        json!("host:80"),
        json!("https://relay.example.com"),
        json!("http://relay.example.com"),
        json!("claude"),
        json!("Bad_Id"),
        json!("line\nbreak"),
        json!("file"),
        json!("systemd"),
        json!("debug"),
        json!("warn"),
        json!(null),
        json!({}),
        json!([]),
        json!(["a"]),
        json!(["a", "b b"]),
        json!(["server.example.com"]),
        json!(["claude", "codex"]),
        json!("x".repeat(61)),
        json!("x".repeat(1025)),
    ]
    .into();
    let nest = |key: &str, value: &Value| {
        let mut at = value.clone();
        for step in key.split('.').rev() {
            at = json!({ step: at });
        }
        at
    };
    let defaults = config::defaults();
    let mut inputs = vec![
        json!({}),
        json!(null),
        json!([]),
        json!("text"),
        json!(5),
        defaults.clone(),
        json!({"name": "Studio", "link": {"port": 5000}}),
        json!({"link": {"enabled": false}, "relay": {}}),
        json!({"unknown": 1}),
        json!({"link": {"nothing": 1}}),
        json!({"link": 5}),
        json!({"relay": {"enabled": true, "url": "https://relay.example.org"}}),
    ];
    for key in &keys {
        for value in &probes {
            inputs.push(nest(key, value));
        }
    }
    let validated: Vec<Value> = inputs
        .iter()
        .map(|input| {
            let checked = config::validate(input);
            json!({"problems": checked.problems, "config": checked.config})
        })
        .collect();
    check_grid("validate", &want["validate"], &validated);

    let raws = [
        json!("true"),
        json!("on"),
        json!("YES"),
        json!("1"),
        json!("0"),
        json!("off"),
        json!("No"),
        json!("false"),
        json!("12"),
        json!("-5"),
        json!("1.5"),
        json!("[1,2]"),
        json!("[\"a\",\"b\"]"),
        json!("a, b ,c"),
        json!(""),
        json!("  "),
        json!("null"),
        json!("none"),
        json!("NONE"),
        json!(" x "),
        json!("https://relay.example.com"),
        json!(true),
        json!(false),
        json!(5),
        json!(null),
        json!(["a"]),
        json!({"a": 1}),
    ];
    let mut parsed = Vec::new();
    for key in std::iter::once("nothing").chain(keys.iter().copied()) {
        for raw in &raws {
            parsed.push(tried(config::parse_value(key, raw).map_err(|error| error.message().to_owned())));
        }
    }
    check_grid("parse", &want["parse"], &parsed);
    for case in want["badJson"].as_array().unwrap() {
        let got = config::parse_value("providers.only", &case["raw"]);
        assert_eq!(got.err().map(|error| error.message().to_owned()), case["error"].as_str().map(str::to_owned), "a value that is not JSON: {}", case["raw"]);
    }

    let mut with = Vec::new();
    for key in std::iter::once("nothing").chain(keys.iter().copied()) {
        for value in &probes {
            with.push(tried(config::with_setting(&defaults, key, value.clone()).map_err(|error| error.message().to_owned())));
        }
    }
    check_grid("withSetting", &want["withSetting"], &with);

    let configs = [
        defaults.clone(),
        config::validate(&json!({"name": "A"})).config,
        config::validate(&json!({"link": {"port": 1}, "logs": {"level": "debug"}})).config,
        config::validate(&json!({"providers": {"only": ["claude"]}})).config,
    ];
    let mut changed = Vec::new();
    for before in &configs {
        for after in &configs {
            changed.push(json!(config::changed(before, after)));
        }
    }
    check_grid("changed", &want["changed"], &changed);

    let described: Vec<Value> = config::SETTINGS
        .iter()
        .map(|setting| json!({"key": setting.key, "default": (setting.default)(), "about": setting.about, "restart": setting.restart}))
        .collect();
    assert_eq!(Value::Array(described), want["describe"]);
    let read: Vec<Value> =
        ["name", "link.port", "link", "relay.url", "nothing", "a.b.c"].iter().map(|key| config::read(&defaults, key).cloned().unwrap_or(Value::Null)).collect();
    assert_eq!(Value::Array(read), want["read"]);
}

#[test]
fn the_log_hides_what_looks_like_a_credential_as_the_javascript_does() {
    for case in golden("scrub").as_array().unwrap() {
        let line = case["line"].as_str().unwrap();
        assert_eq!(logs::scrub(line), case["scrubbed"].as_str().unwrap(), "{line:?}");
    }
}

#[test]
fn an_agents_identity_holds_what_the_javascript_lets_it_hold() {
    let want = golden("identity");
    let long = |text: &str, count: usize| json!(text.repeat(count));
    // `undefined` has no JSON: the generator names it "\u0000undefined".
    let nothing = json!("\u{0}undefined");
    let values = [
        nothing.clone(),
        json!(null),
        json!(""),
        json!("  "),
        json!("Scout"),
        json!("  padded  "),
        json!(5),
        json!(true),
        json!({}),
        json!(["a"]),
        json!("a[b"),
        json!("a<b"),
        json!("a>b"),
        json!("a]b"),
        long("x", 60),
        long("x", 61),
        long("y", 80),
        long("y", 81),
        long("z", 240),
        long("z", 241),
        json!("\u{7}bell"),
        json!("tab\there"),
        json!("right\u{202e}left"),
        json!("zero\u{200b}width"),
        json!("caf\u{e9}"),
        json!("\u{1f600}"),
        long("\u{1f600}", 8),
        long("\u{1f600}", 9),
        json!("line\nbreak"),
        json!("\u{a0}"),
        json!("a\u{2028}b"),
    ];
    let unwrap = |value: &Value| if value == &nothing { Value::Null } else { value.clone() };
    let mut fields = Vec::new();
    for field in ["name", "role", "about", "source", "emoji", "hostName", "other"] {
        for value in &values {
            fields.push(match identity::identity_field(field, &unwrap(value)) {
                Ok(text) => json!({"ok": text}),
                Err(error) => match error.code() {
                    Some(code) => json!({"error": error.message(), "code": code}),
                    None => json!({"error": error.message()}),
                },
            });
        }
    }
    check_grid("fields", &want["fields"], &fields);

    let agent_id = "agent_0123456789abcdef0123456789abcdef";
    let identities = [
        json!(null),
        json!({}),
        json!({"agentId": agent_id}),
        json!({"agentId": agent_id, "name": "Scout"}),
        json!({"agentId": "agent_x", "name": "Scout"}),
        json!({"agentId": agent_id, "name": "Scout", "role": "R", "about": "A", "source": "S", "emoji": "E"}),
        json!({"agentId": agent_id, "name": "Scout", "role": "", "about": null}),
    ];
    let hosts = [nothing.clone(), json!(null), json!(""), json!("Mac Studio"), json!("bad[host"), long("h", 61), json!(" spaced ")];
    let mut from = Vec::new();
    for known in &identities {
        for host in &hosts {
            let host = unwrap(host);
            from.push(identity::external_agent_from(known, host.as_str()).unwrap_or(Value::Null));
        }
    }
    check_grid("from", &want["from"], &from);

    let raws = [
        json!(null),
        json!([]),
        json!("x"),
        json!({}),
        json!({"kind": "agent"}),
        json!({"kind": "agent", "agentId": agent_id}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Scout"}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Scout", "via": "external"}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Scout", "role": "R", "about": "A", "source": "S", "emoji": "E", "hostName": "H", "via": "external"}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Scout", "extra": 1}),
        json!({"kind": "agent", "agentId": "bot_1", "name": "Scout"}),
        json!({"kind": "agent", "agentId": "agent_00000000000000000000000000000000", "name": "Scout"}),
        json!({"kind": "agent", "agentId": agent_id, "name": "  Scout  ", "role": "  "}),
        json!({"kind": "agent", "agentId": agent_id, "name": "S".repeat(61)}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Scout", "role": 5}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Sc[out"}),
        json!({"kind": "agent", "agentId": agent_id, "name": "Scout", "about": null}),
        json!({"kind": "bot", "agentId": agent_id, "name": "Scout"}),
    ];
    let taken = [
        json!({"bots": [{"id": "bot_1"}], "team": {"members": [{"id": "mem_1"}], "people": [{"id": "per_1"}]}}),
        json!({"bots": [], "team": {}}),
        json!({"bots": [{"id": agent_id}]}),
        json!({"team": {"members": [{"id": agent_id}]}}),
        json!({"team": {"people": [{"id": agent_id}]}}),
        json!(null),
    ];
    let mut agent = Vec::new();
    for raw in &raws {
        for around in &taken {
            let bots = around.at("bots").as_array().cloned().unwrap_or_default();
            agent.push(identity::agent_from(raw, &bots, around.at("team")).unwrap_or(Value::Null));
        }
    }
    check_grid("agent", &want["agent"], &agent);
}

#[test]
fn the_places_of_things_are_what_the_javascript_says() {
    let mut cases = Vec::new();
    for platform in ["linux", "darwin"] {
        for root in [None, Some("/srv/botkins"), Some("/a/../b"), Some("/a//b/")] {
            for socket in [None, Some("/tmp/x.sock"), Some("/tmp/../s.sock")] {
                for env in [
                    (None, None, None),
                    (Some("/env/dir"), None, None),
                    (None, Some("/env/s.sock"), None),
                    (None, None, Some("/xdg")),
                    (Some(""), Some(""), None),
                ] {
                    for uid in [0u32, 1000] {
                        for record in [None, Some("/opt/botkins-data")] {
                            for owns in [false, true] {
                                for exists in [false, true] {
                                    let settings = paths::Settings {
                                        root: root.map(str::to_owned),
                                        socket: socket.map(str::to_owned),
                                        data_dir_env: env.0.map(str::to_owned),
                                        socket_env: env.1.map(str::to_owned),
                                        xdg_data_home: env.2.map(str::to_owned),
                                        platform: platform.into(),
                                        home: PathBuf::from("/home/ada"),
                                        uid: Some(uid),
                                        owns: Box::new(move |_, _| owns),
                                        record: Box::new(move || record.map(|dir| json!({"dataDir": dir}))),
                                        exists: Box::new(move |_| exists),
                                    };
                                    let shown = paths::terminal_paths(&settings);
                                    let text = |path: &std::path::Path| json!(path.to_string_lossy());
                                    cases.push(json!({
                                        "root": text(&shown.root), "dataDir": text(&shown.data_dir), "config": text(&shown.config), "logs": text(&shown.logs), "logFile": text(&shown.log_file),
                                        "runDir": text(&shown.run_dir), "socket": text(&shown.socket), "scope": shown.scope,
                                    }));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    check_grid("paths", &golden("paths"), &cases);
}

#[test]
fn a_pairing_code_is_drawn_as_the_javascript_draws_it() {
    for case in golden("qr").as_array().unwrap() {
        let url = case["url"].as_str().unwrap();
        assert_eq!(qr::qr_text(url), case["text"].as_str().unwrap(), "{url}");
    }
}

#[test]
fn text_that_is_not_json_is_refused_in_the_words_of_the_javascript_engine() {
    let mut wrong = Vec::new();
    for case in golden("json-errors").as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        let got = bk_control::json_error::message(text);
        if got.as_deref() != case["message"].as_str() {
            wrong.push(format!("{text:?}\n  rust: {got:?}\n  js:   {:?}", case["message"]));
        }
    }
    assert!(wrong.is_empty(), "{} differ:\n{}", wrong.len(), wrong.join("\n"));
}

#[cfg(unix)]
/// Spaces, panels, cards and tasks as the command line is shown them: the records of `views.json` in a workspace, and the
/// same calls, need the same answers with their fields in the same order.
#[tokio::test]
async fn spaces_panels_cards_and_tasks_are_shown_as_the_javascript_host_shows_them() {
    let want = golden("views");
    let host = common::Harness::new().await;
    host.ws.set_team(want["team"].clone());
    {
        let records = |key: &str| want["state"][key].as_array().cloned().unwrap();
        let mut state = host.ws.write();
        for bot in records("bots") {
            state.bots_mut().push(serde_json::from_value(bot).unwrap());
        }
        for (docs, key) in
            [(Docs::Projects, "projects"), (Docs::Workflows, "workflows"), (Docs::Tasks, "tasks"), (Docs::Spaces, "spaces"), (Docs::Panels, "panels")]
        {
            *state.docs_mut(docs) = records(key);
        }
        *state.key_mut("board") = want["state"]["board"].clone();
    }
    for case in want["answers"].as_array().unwrap() {
        let method = case["method"].as_str().unwrap();
        let args = case["args"].as_array().cloned().unwrap();
        let line = format!("{method} {}", js::stringify(&case["args"]));
        match host.call(method, args).await {
            Ok(value) => assert_eq!(js::stringify(&value), js::stringify(&case["value"]), "{line}"),
            Err(error) => assert_eq!(json!(error.message()), case["error"], "{line}"),
        }
    }
    host.close().await;
}
